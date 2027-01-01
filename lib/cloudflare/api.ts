/**
 * The Cloudflare API calls DNS and Firewall make, each reply checked against
 * the shape the API documents before anything is decided from it.
 */
import { isIP } from "node:net";
import { dnsName, quoteTxt, unquoteTxt } from "../dns-name";
import { type ApiFetch, type Backoff, isTransient, ProviderError, ProviderHttp } from "../provider-http";
import { type Grant, parseResources, type TokenOwner } from "./access";
import { PERMISSIONS } from "./tokens";

export { quoteTxt, unquoteTxt };

const API = "https://api.cloudflare.com/client/v4";
const MAX_INVENTORY = 100_000;
const DNS_READ = "DNS: Read";
/** Cloudflare's list can disagree with its own count for a moment after a write. */
const REREAD_DELAYS_MS = [500, 1500];

/** A listing that was not consistent from first page to last. */
class InconsistentRead extends ProviderError {}

export interface CfAccount {
  id: string;
  name: string;
}

export interface CfZone {
  id: string;
  name: string;
  status: string;
  nameServers: string[];
  account: CfAccount;
}

export interface CfRecord {
  id: string;
  type: string;
  name: string;
  /** TXT unquoted; SRV and CAA as their text form. */
  content: string;
  proxied: boolean;
  ttl: number;
  priority: number | null;
  comment: string | null;
}

export interface CfRule {
  id: string;
  ref: string;
  action: string;
  expression: string;
  description: string;
  enabled: boolean;
  action_parameters?: unknown;
  logging?: unknown;
}

export interface CfRuleset {
  id: string;
  rules: CfRule[];
}

/** A record as it is written: what `CfRecord` holds, without the identity Cloudflare gives it. */
export type RecordWrite = Pick<CfRecord, "type" | "name" | "content" | "proxied" | "ttl" | "priority">;

/** `position` moves the rule among the phase's others: after the named one, or last when empty. */
export type RuleWrite = Omit<CfRule, "id"> & { position?: { after: string } };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProviderError("Cloudflare", "returned a reply this addon does not understand");
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value)) throw new ProviderError("Cloudflare", "returned an identifier this addon does not understand");
  return value;
}

function text(value: unknown, max = 4096): string {
  if (typeof value !== "string" || value.length > max) throw new ProviderError("Cloudflare", "returned a value this addon does not understand");
  return value;
}

function parseZone(value: unknown): CfZone {
  const raw = object(value);
  const account = object(raw.account);
  const nameServers = Array.isArray(raw.name_servers) ? raw.name_servers.map((server) => text(server, 253).toLowerCase()) : [];
  const name = text(raw.name, 253).toLowerCase();
  if (!dnsName(name)) throw new ProviderError("Cloudflare", "returned a zone with an invalid name");
  return {
    id: id(raw.id),
    name,
    status: text(raw.status, 40),
    nameServers,
    account: { id: id(account.id), name: typeof account.name === "string" ? account.name.slice(0, 120) : "" },
  };
}

function parseAccount(value: unknown): CfAccount {
  const raw = object(value);
  return { id: id(raw.id), name: typeof raw.name === "string" ? raw.name.slice(0, 120) : "" };
}

function dataNumber(data: Record<string, unknown>, key: string): number {
  const value = Number(data[key]);
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new ProviderError("Cloudflare", `returned a record with an invalid ${key}`);
  return value;
}

export function parseRecord(value: unknown): CfRecord {
  const raw = object(value);
  const type = text(raw.type, 16).toUpperCase();
  const name = text(raw.name, 253).toLowerCase().replace(/\.$/, "");
  let content = typeof raw.content === "string" ? raw.content : "";
  let priority = raw.priority == null ? null : Number(raw.priority);
  if (type === "TXT") content = unquoteTxt(content);
  if (type === "SRV" && raw.data && typeof raw.data === "object") {
    const data = raw.data as Record<string, unknown>;
    priority = dataNumber(data, "priority");
    content = `${dataNumber(data, "weight")} ${dataNumber(data, "port")} ${text(data.target, 253).toLowerCase().replace(/\.$/, "")}`;
  }
  if (type === "CAA" && raw.data && typeof raw.data === "object") {
    const data = raw.data as Record<string, unknown>;
    content = `${dataNumber(data, "flags")} ${text(data.tag, 32)} "${text(data.value, 1024)}"`;
  }
  if (type === "A" && isIP(content) !== 4 || type === "AAAA" && isIP(content) !== 6) {
    throw new ProviderError("Cloudflare", `returned an address record for ${name} that is not an address`);
  }
  const ttl = Number(raw.ttl ?? 1);
  if (!Number.isInteger(ttl) || ttl < 1) throw new ProviderError("Cloudflare", `returned an invalid TTL for ${name}`);
  if (priority !== null && (!Number.isInteger(priority) || priority < 0 || priority > 65535)) {
    throw new ProviderError("Cloudflare", `returned an invalid priority for ${name}`);
  }
  return {
    id: id(raw.id),
    type,
    name,
    content,
    proxied: raw.proxied === true,
    ttl,
    priority: type === "MX" || type === "SRV" ? priority : null,
    comment: typeof raw.comment === "string" ? raw.comment : null,
  };
}

function parseRuleset(value: unknown): CfRuleset {
  const raw = object(value);
  if (!Array.isArray(raw.rules ?? [])) throw new ProviderError("Cloudflare", "returned a ruleset this addon does not understand");
  const rules = ((raw.rules ?? []) as unknown[]).map((entry) => {
    const rule = object(entry);
    return {
      id: id(rule.id),
      ref: typeof rule.ref === "string" ? rule.ref : "",
      action: text(rule.action, 64),
      expression: text(rule.expression, 8192),
      description: typeof rule.description === "string" ? rule.description : "",
      enabled: rule.enabled !== false,
      action_parameters: rule.action_parameters,
      logging: rule.logging,
    };
  });
  return { id: id(raw.id), rules };
}

function recordBody(record: RecordWrite): Record<string, unknown> {
  const body: Record<string, unknown> = { type: record.type, name: record.name, ttl: record.ttl };
  if (record.type === "A" || record.type === "AAAA" || record.type === "CNAME") body.proxied = record.proxied;
  if (record.type === "SRV") {
    const [weight, port, target] = record.content.split(/\s+/);
    body.data = { priority: record.priority ?? 0, weight: Number(weight), port: Number(port), target };
  } else if (record.type === "CAA") {
    const match = /^(\d+)\s+(\S+)\s+"?(.*?)"?$/.exec(record.content)!;
    body.data = { flags: Number(match[1]), tag: match[2], value: match[3] };
  } else {
    body.content = record.type === "TXT" ? quoteTxt(record.content) : record.content;
  }
  if (record.type === "MX") body.priority = record.priority ?? 0;
  return body;
}

const PHASE_PERMISSIONS: Record<string, string> = {
  http_config_settings: PERMISSIONS.configRules.label,
  http_request_firewall_custom: PERMISSIONS.waf.label,
  http_request_dynamic_redirect: PERMISSIONS.redirects.label,
};
const rulesPermission = (phase: string) => PHASE_PERMISSIONS[phase] ?? "rules permissions";

export type Verified = TokenOwner & { active: boolean; status: string; id: string | null };

/** A token's own details that cannot be understood: reading them again will not help. */
export class UnreadableToken extends ProviderError {}

function parsePolicies(policies: unknown): Grant[] {
  if (!Array.isArray(policies)) throw new ProviderError("Cloudflare", "returned a token this addon does not understand");
  return policies.map((entry) => {
    const policy = object(entry);
    if (policy.effect !== "allow" && policy.effect !== "deny") throw new ProviderError("Cloudflare", "returned a token policy this addon does not understand");
    const groups = Array.isArray(policy.permission_groups) ? policy.permission_groups : [];
    const { resources, unknown } = parseResources(policy.resources);
    return {
      ...(unknown ? { unknown: true as const } : {}),
      allow: policy.effect === "allow",
      permissions: groups.map((group) => {
        const name = group && typeof group === "object" ? (group as Record<string, unknown>).name : undefined;
        // Matched by name: a group without one would read as a permission the token lacks.
        if (typeof name !== "string" || !name || name.length > 120) throw new ProviderError("Cloudflare", "returned a permission group without a name");
        return name;
      }),
      resources,
    };
  });
}

/** How every error names a permission Cloudflare refused, so a page can offer to edit the token beside it. */
export const TOKEN_LACKS = "the token lacks ";

export const tokenOwner = ({ owner, accountId, id }: Verified): TokenOwner => ({ owner, accountId, ...(id ? { tokenId: id } : {}) });

function verified(result: unknown, owner: TokenOwner): Verified {
  const raw = object(result);
  const status = text(raw.status, 40);
  return { ...owner, active: status === "active", status, id: typeof raw.id === "string" && /^[a-f0-9]{32}$/.test(raw.id) ? raw.id : null };
}

/** Cloudflare's UUIDs, as Access and per-hostname origin pulls name their objects. */
function uuid(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9-]{32,36}$/.test(value)) throw new ProviderError("Cloudflare", "returned an identifier this addon does not understand");
  return value;
}

/** A Cloudflare Tunnel; `status` is Cloudflare's: inactive, degraded, healthy or down. */
export interface CfTunnel { id: string; name: string; status: string }

function parseTunnel(value: unknown): CfTunnel {
  const raw = object(value);
  return { id: uuid(raw.id), name: typeof raw.name === "string" ? raw.name.slice(0, 200) : "", status: typeof raw.status === "string" ? raw.status : "" };
}

/** A per-hostname origin-pull certificate, or a hostname's use of one; `status` is Cloudflare's deployment state. */
export interface CfHostnameAuth {
  hostname: string;
  certId: string | null;
  enabled: boolean | null;
  status: string;
  certStatus: string;
}

export interface CfAccessApp {
  id: string;
  name: string;
  domain: string;
  policies: string[];
  allowedIdps: string[];
}

export interface CfAccessPolicy {
  id: string;
  name: string;
  decision: string;
  /** The emails its include rules name, lower case, sorted. */
  emails: string[];
  /** Include rules other than an email. */
  otherRules: number;
}

function parseAccessApp(value: unknown): CfAccessApp {
  const raw = object(value);
  const policies = Array.isArray(raw.policies) ? raw.policies : [];
  return {
    id: uuid(raw.id),
    name: typeof raw.name === "string" ? raw.name.slice(0, 200) : "",
    domain: typeof raw.domain === "string" ? raw.domain.toLowerCase() : "",
    policies: policies.flatMap((policy) => {
      const policyId = typeof policy === "string" ? policy : policy && typeof policy === "object" ? (policy as Record<string, unknown>).id : undefined;
      return typeof policyId === "string" ? [policyId] : [];
    }),
    allowedIdps: Array.isArray(raw.allowed_idps) ? raw.allowed_idps.filter((idp): idp is string => typeof idp === "string") : [],
  };
}

function parseAccessPolicy(value: unknown): CfAccessPolicy {
  const raw = object(value);
  const include = Array.isArray(raw.include) ? raw.include : [];
  const emails: string[] = [];
  let otherRules = 0;
  for (const rule of include) {
    const email = rule && typeof rule === "object" ? ((rule as Record<string, unknown>).email as Record<string, unknown> | undefined)?.email : undefined;
    if (typeof email === "string") emails.push(email.toLowerCase());
    else otherRules++;
  }
  return { id: uuid(raw.id), name: typeof raw.name === "string" ? raw.name : "", decision: typeof raw.decision === "string" ? raw.decision : "", emails: [...new Set(emails)].sort(), otherRules };
}

function parseHostnameAuth(value: unknown): CfHostnameAuth {
  const raw = object(value);
  return {
    hostname: text(raw.hostname, 253).toLowerCase(),
    certId: typeof raw.cert_id === "string" && raw.cert_id ? uuid(raw.cert_id) : null,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : null,
    status: typeof raw.status === "string" ? raw.status : "",
    certStatus: typeof raw.cert_status === "string" ? raw.cert_status : "",
  };
}

function accessPolicyBody(name: string, emails: string[]): Record<string, unknown> {
  return { name, decision: "allow", include: emails.map((email) => ({ email: { email } })) };
}

export class CloudflareApi {
  readonly http: ProviderHttp;

  /** Permissions Cloudflare refused this token, by label. */
  readonly refused = new Set<string>();

  /** Permissions a call that needs them went through with, by label. */
  readonly allowed = new Set<string>();

  constructor(token: string, fetcher?: ApiFetch, backoff?: Backoff) {
    this.http = new ProviderHttp("Cloudflare", API, { Authorization: `Bearer ${token}` }, fetcher, backoff);
  }

  /** Cloudflare refuses a permission the token lacks with a bare "Authentication error"; name the permission instead. */
  private async needs<T>(permission: string, run: () => Promise<T>, recordAllowed = true): Promise<T> {
    try {
      const result = await run();
      if (recordAllowed) this.allowed.add(permission);
      return result;
    } catch (error) {
      if (!(error instanceof ProviderError) || error.status !== 403) throw error;
      this.refused.add(permission);
      const reason = error.message.replace(/^Cloudflare: /, "");
      throw new ProviderError("Cloudflare", `${TOKEN_LACKS}${permission} for this zone (${reason})`, 403);
    }
  }

  /** The envelope's `result`, or the API's own reason for refusing. */
  private async call(path: string, method = "GET", body?: unknown, timeoutMs?: number): Promise<{ result: unknown; info: unknown; status: number }> {
    const { status, json } = await this.http.request(path, method, body, timeoutMs);
    const reply = json && typeof json === "object" ? json as Record<string, unknown> : {};
    if (reply.success === true && status < 400) return { result: reply.result, info: reply.result_info, status };
    const errors = Array.isArray(reply.errors) ? reply.errors as { code?: unknown; message?: unknown }[] : [];
    const reasons = errors
      .map((error) => `${typeof error.message === "string" ? this.http.clean(error.message).slice(0, 160) : "error"}${Number.isInteger(error.code) ? ` (${error.code})` : ""}`)
      .join("; ");
    throw new ProviderError("Cloudflare", reasons || `HTTP ${status}`, status);
  }

  /** Every page of a listing, read again from the start when it was not consistent. */
  private async pages<T>(path: string, perPage: number, parse: (value: unknown) => T & { id: string }): Promise<T[]> {
    for (const delay of REREAD_DELAYS_MS) {
      try {
        return await this.readPages(path, perPage, parse);
      } catch (error) {
        if (!(error instanceof InconsistentRead)) throw error;
        await Bun.sleep(delay);
      }
    }
    return this.readPages(path, perPage, parse);
  }

  private async readPages<T>(path: string, perPage: number, parse: (value: unknown) => T & { id: string }): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let total: number | null = null;
    for (let page = 1; ; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const { result, info } = await this.call(`${path}${separator}page=${page}&per_page=${perPage}`);
      const meta = object(info);
      if (!Array.isArray(result) || meta.page !== page || !Number.isSafeInteger(meta.total_count) || !Number.isSafeInteger(meta.total_pages)) {
        throw new ProviderError("Cloudflare", "returned a page this addon does not understand");
      }
      const count = meta.total_count as number;
      if (count > MAX_INVENTORY) throw new ProviderError("Cloudflare", "returned more entries than this addon reads");
      if (total !== null && count !== total) throw new InconsistentRead("Cloudflare", "changed while it was being read; check again");
      total = count;
      for (const entry of result) {
        const item = parse(entry);
        if (seen.has(item.id)) throw new InconsistentRead("Cloudflare", "returned the same entry twice while paging; check again");
        seen.add(item.id);
        items.push(item);
      }
      if (page >= (meta.total_pages as number)) break;
      if (result.length === 0) throw new InconsistentRead("Cloudflare", "stopped returning entries part way through");
    }
    if (items.length !== total) throw new InconsistentRead("Cloudflare", "returned fewer entries than it counted; check again");
    return items;
  }

  /** Whether the token is active, and who owns it. User tokens and account tokens verify at different paths. */
  async verify(): Promise<Verified> {
    try {
      const { result } = await this.call("/user/tokens/verify");
      return verified(result, { owner: "user", accountId: null });
    } catch (error) {
      if (!(error instanceof ProviderError) || isTransient(error)) throw error;
    }
    const accounts = await this.accounts();
    if (!accounts.length) {
      const known = new Map((await this.zones()).map((zone) => [zone.account.id, zone.account]));
      accounts.push(...known.values());
    }
    for (const account of accounts) {
      try {
        const { result } = await this.call(`/accounts/${account.id}/tokens/verify`);
        return verified(result, { owner: "account", accountId: account.id });
      } catch (error) {
        if (!(error instanceof ProviderError) || isTransient(error)) throw error;
      }
    }
    return { active: false, status: "invalid", id: null, owner: "user", accountId: null };
  }

  /** The token's own policies, which it reads only with API Tokens: Read (Account API Tokens: Read for an account token). */
  async policies(owner: TokenOwner, tokenId: string): Promise<Grant[]> {
    const base = owner.owner === "account" ? `/accounts/${id(owner.accountId)}` : "/user";
    const { result } = await this.call(`${base}/tokens/${id(tokenId)}`);
    try {
      return parsePolicies(object(result).policies);
    } catch (error) {
      throw error instanceof ProviderError ? new UnreadableToken("Cloudflare", error.message.replace(/^Cloudflare: /, "")) : error;
    }
  }

  /** The accounts the token can see. A token without account permissions sees none, which is not an error. */
  async accounts(): Promise<CfAccount[]> {
    try {
      return await this.pages("/accounts", 50, parseAccount);
    } catch (error) {
      if (error instanceof ProviderError && (error.status === 401 || error.status === 403)) return [];
      throw error;
    }
  }

  zones(): Promise<CfZone[]> {
    return this.pages("/zones", 50, parseZone);
  }

  /** `permission` is what a refusal names: DNS: Edit where the caller goes on to write. */
  records(zoneId: string, permission = DNS_READ): Promise<CfRecord[]> {
    return this.needs(permission, () => this.pages(`/zones/${id(zoneId)}/dns_records`, 1000, parseRecord), false);
  }

  async createRecord(zoneId: string, record: RecordWrite, comment: string): Promise<CfRecord> {
    const { result } = await this.needs(PERMISSIONS.dns.label, () => this.call(`/zones/${id(zoneId)}/dns_records`, "POST", { ...recordBody(record), comment }));
    return parseRecord(result);
  }

  /** Leaves the record's comment and tags as they are. */
  async updateRecord(zoneId: string, recordId: string, record: RecordWrite): Promise<CfRecord> {
    const { result } = await this.needs(PERMISSIONS.dns.label, () => this.call(`/zones/${id(zoneId)}/dns_records/${id(recordId)}`, "PATCH", recordBody(record)));
    return parseRecord(result);
  }

  async deleteRecord(zoneId: string, recordId: string): Promise<void> {
    await this.needs(PERMISSIONS.dns.label, () => this.call(`/zones/${id(zoneId)}/dns_records/${id(recordId)}`, "DELETE"));
  }

  /** Deletes and creates records in one transaction, so the name is never without either set. */
  async swapRecords(zoneId: string, deletes: string[], posts: (RecordWrite & { comment: string | null })[]): Promise<void> {
    await this.needs(PERMISSIONS.dns.label, () => this.call(`/zones/${id(zoneId)}/dns_records/batch`, "POST", {
      deletes: deletes.map((recordId) => ({ id: id(recordId) })),
      posts: posts.map(({ comment, ...record }) => ({ ...recordBody(record), ...comment ? { comment } : {} })),
    }));
  }

  async setting(zoneId: string, setting: string): Promise<string> {
    // A GET succeeds with Zone Settings: Read alone, so never mark Edit allowed from a read.
    const { result } = await this.needs(PERMISSIONS.zoneSettings.label, () => this.call(`/zones/${id(zoneId)}/settings/${setting}`), false);
    return text(object(result).value, 40);
  }

  async setSetting(zoneId: string, setting: string, value: string): Promise<void> {
    await this.needs(PERMISSIONS.zoneSettings.label, () => this.call(`/zones/${id(zoneId)}/settings/${setting}`, "PATCH", { value }));
  }

  /** The zone's ruleset for one phase, or null when it has none yet. */
  async entrypoint(zoneId: string, phase: string): Promise<CfRuleset | null> {
    try {
      const { result } = await this.needs(rulesPermission(phase), () => this.call(`/zones/${id(zoneId)}/rulesets/phases/${phase}/entrypoint`));
      return parseRuleset(result);
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) return null;
      throw error;
    }
  }

  async createEntrypoint(zoneId: string, phase: string, rules: RuleWrite[], name = "CloudPanel DNS"): Promise<CfRuleset> {
    const { result } = await this.needs(rulesPermission(phase), () => this.call(`/zones/${id(zoneId)}/rulesets`, "POST", { name, kind: "zone", phase, rules }));
    return parseRuleset(result);
  }

  /** Adds one rule, leaving the phase's other rules alone. */
  async addRule(zoneId: string, phase: string, rulesetId: string, rule: RuleWrite): Promise<CfRuleset> {
    const { result } = await this.needs(rulesPermission(phase), () => this.call(`/zones/${id(zoneId)}/rulesets/${rulesetId}/rules`, "POST", rule));
    return parseRuleset(result);
  }

  async updateRule(zoneId: string, phase: string, rulesetId: string, ruleId: string, rule: RuleWrite): Promise<CfRuleset> {
    const { result } = await this.needs(rulesPermission(phase), () => this.call(`/zones/${id(zoneId)}/rulesets/${rulesetId}/rules/${ruleId}`, "PATCH", rule));
    return parseRuleset(result);
  }

  async deleteRule(zoneId: string, phase: string, rulesetId: string, ruleId: string): Promise<void> {
    await this.needs(rulesPermission(phase), () => this.call(`/zones/${id(zoneId)}/rulesets/${id(rulesetId)}/rules/${id(ruleId)}`, "DELETE"));
  }

  /** The records at one name. */
  async recordsAt(zoneId: string, name: string): Promise<CfRecord[]> {
    const records = await this.needs(DNS_READ, () => this.pages(`/zones/${id(zoneId)}/dns_records?name=${encodeURIComponent(name)}`, 100, parseRecord), false);
    return records.filter((record) => record.name === name);
  }

  private async orNull<T>(run: () => Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) return null;
      throw error;
    }
  }

  private origin(zoneId: string, rest = ""): string {
    return `/zones/${id(zoneId)}/origin_tls_client_auth/hostnames${rest}`;
  }

  async uploadHostnameCertificate(zoneId: string, certificate: string, privateKey: string): Promise<{ id: string; status: string }> {
    const { result } = await this.needs(PERMISSIONS.originPulls.label, () => this.call(this.origin(zoneId, "/certificates"), "POST", { certificate, private_key: privateKey }));
    const raw = object(result);
    return { id: uuid(raw.id), status: typeof raw.status === "string" ? raw.status : "" };
  }

  async hostnameCertificate(zoneId: string, certId: string): Promise<{ id: string; status: string } | null> {
    return this.orNull(async () => {
      const { result } = await this.needs(PERMISSIONS.originPulls.label, () => this.call(this.origin(zoneId, `/certificates/${uuid(certId)}`)));
      const raw = object(result);
      return { id: uuid(raw.id), status: typeof raw.status === "string" ? raw.status : "" };
    });
  }

  /** The zone's per-hostname certificates, each with its PEM, to find one whose upload's reply was lost. */
  async hostnameCertificates(zoneId: string): Promise<{ id: string; certificate: string }[]> {
    const { result } = await this.needs(PERMISSIONS.originPulls.label, () => this.call(this.origin(zoneId, "/certificates?per_page=1000")));
    if (!Array.isArray(result)) throw new ProviderError("Cloudflare", "returned a list this addon does not understand");
    return result.map((entry) => {
      const raw = object(entry);
      return { id: uuid(raw.id), certificate: typeof raw.certificate === "string" ? raw.certificate : "" };
    });
  }

  async deleteHostnameCertificate(zoneId: string, certId: string): Promise<void> {
    await this.orNull(() => this.needs(PERMISSIONS.originPulls.label, () => this.call(this.origin(zoneId, `/certificates/${uuid(certId)}`), "DELETE")));
  }

  /** `enabled: null` takes the certificate off the hostname, which Cloudflare requires before deleting it. */
  async setHostnameAuth(zoneId: string, hostname: string, certId: string, enabled: boolean | null): Promise<CfHostnameAuth | null> {
    const { result } = await this.needs(PERMISSIONS.originPulls.label, () => this.call(this.origin(zoneId), "PUT", { config: [{ hostname, cert_id: uuid(certId), enabled }] }));
    const items = Array.isArray(result) ? result.map(parseHostnameAuth) : [];
    return items.find((item) => item.hostname === hostname) ?? null;
  }

  async hostnameAuth(zoneId: string, hostname: string): Promise<CfHostnameAuth | null> {
    return this.orNull(async () => {
      const { result } = await this.needs(PERMISSIONS.originPulls.label, () => this.call(this.origin(zoneId, `/${encodeURIComponent(hostname)}`)));
      return parseHostnameAuth(result);
    });
  }

  /** One page of up to 1000, which is more Access objects than this addon looks for. */
  private async accessList(accountId: string, path: string, permission: string): Promise<unknown[]> {
    const { result } = await this.needs(permission, () => this.call(`/accounts/${id(accountId)}/access/${path}${path.includes("?") ? "&" : "?"}per_page=1000`));
    if (!Array.isArray(result)) throw new ProviderError("Cloudflare", "returned a list this addon does not understand");
    return result;
  }

  async identityProviders(accountId: string): Promise<{ id: string; type: string; name: string }[]> {
    return (await this.accessList(accountId, "identity_providers", PERMISSIONS.accessIdentity.label)).map((entry) => {
      const raw = object(entry);
      return { id: uuid(raw.id), type: typeof raw.type === "string" ? raw.type : "", name: typeof raw.name === "string" ? raw.name : "" };
    });
  }

  async createIdentityProvider(accountId: string, name: string, type: string): Promise<string> {
    const { result } = await this.needs(PERMISSIONS.accessIdentity.label, () => this.call(`/accounts/${id(accountId)}/access/identity_providers`, "POST", { name, type, config: {} }));
    return uuid(object(result).id);
  }

  async accessApps(accountId: string, domain: string): Promise<CfAccessApp[]> {
    return (await this.accessList(accountId, `apps?domain=${encodeURIComponent(domain)}`, PERMISSIONS.accessApps.label)).map(parseAccessApp);
  }

  async accessApp(accountId: string, appId: string): Promise<CfAccessApp | null> {
    return this.orNull(async () => {
      const { result } = await this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/apps/${uuid(appId)}`));
      return parseAccessApp(result);
    });
  }

  async createAccessApp(accountId: string, body: Record<string, unknown>): Promise<CfAccessApp> {
    const { result } = await this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/apps`, "POST", body));
    return parseAccessApp(result);
  }

  async updateAccessApp(accountId: string, appId: string, body: Record<string, unknown>): Promise<CfAccessApp> {
    const { result } = await this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/apps/${uuid(appId)}`, "PUT", body));
    return parseAccessApp(result);
  }

  async deleteAccessApp(accountId: string, appId: string): Promise<void> {
    await this.orNull(() => this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/apps/${uuid(appId)}`, "DELETE")));
  }

  async accessPolicy(accountId: string, policyId: string): Promise<CfAccessPolicy | null> {
    return this.orNull(async () => {
      const { result } = await this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/policies/${uuid(policyId)}`));
      return parseAccessPolicy(result);
    });
  }

  async accessPolicies(accountId: string): Promise<CfAccessPolicy[]> {
    return (await this.accessList(accountId, "policies", PERMISSIONS.accessApps.label)).map(parseAccessPolicy);
  }

  /** An allow policy for exactly these emails. */
  async createAccessPolicy(accountId: string, name: string, emails: string[]): Promise<CfAccessPolicy> {
    const { result } = await this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/policies`, "POST", accessPolicyBody(name, emails)));
    return parseAccessPolicy(result);
  }

  /** A Bypass policy for everyone, for a path Access must leave open. */
  async createBypassPolicy(accountId: string, name: string): Promise<CfAccessPolicy> {
    const { result } = await this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/policies`, "POST", { name, decision: "bypass", include: [{ everyone: {} }] }));
    return parseAccessPolicy(result);
  }

  async updateAccessPolicy(accountId: string, policyId: string, name: string, emails: string[]): Promise<CfAccessPolicy> {
    const { result } = await this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/policies/${uuid(policyId)}`, "PUT", accessPolicyBody(name, emails)));
    return parseAccessPolicy(result);
  }

  async deleteAccessPolicy(accountId: string, policyId: string): Promise<void> {
    await this.orNull(() => this.needs(PERMISSIONS.accessApps.label, () => this.call(`/accounts/${id(accountId)}/access/policies/${uuid(policyId)}`, "DELETE")));
  }

  private async tunnel(accountId: string, rest = "", method = "GET", body?: unknown, timeoutMs?: number): Promise<unknown> {
    return (await this.needs(PERMISSIONS.tunnel.label, () => this.call(`/accounts/${id(accountId)}/cfd_tunnel${rest}`, method, body, timeoutMs))).result;
  }

  /** A tunnel whose routes Cloudflare keeps, so the server needs only its token. */
  async createTunnel(accountId: string, name: string): Promise<CfTunnel> {
    return parseTunnel(await this.tunnel(accountId, "", "POST", { name, config_src: "cloudflare" }));
  }

  /** The tunnel with exactly this name, for one whose creation was never answered. */
  async tunnelNamed(accountId: string, name: string): Promise<CfTunnel | null> {
    const result = await this.tunnel(accountId, `?is_deleted=false&name=${encodeURIComponent(name)}`);
    if (!Array.isArray(result)) throw new ProviderError("Cloudflare", "returned a list this addon does not understand");
    return result.map(parseTunnel).find((tunnel) => tunnel.name === name) ?? null;
  }

  async tunnelById(accountId: string, tunnelId: string): Promise<CfTunnel | null> {
    return this.orNull(async () => {
      const result = object(await this.tunnel(accountId, `/${uuid(tunnelId)}`));
      return result.deleted_at ? null : parseTunnel(result);
    });
  }

  /** What `cloudflared` runs the tunnel with. */
  async tunnelToken(accountId: string, tunnelId: string): Promise<string> {
    const token = text(await this.tunnel(accountId, `/${uuid(tunnelId)}/token`));
    if (!/^[A-Za-z0-9+/=_-]{20,}$/.test(token)) throw new ProviderError("Cloudflare", "returned a tunnel token this addon does not understand");
    return token;
  }

  /** One hostname to one local HTTPS service with its own certificate, and nothing else. */
  async setTunnelRoute(accountId: string, tunnelId: string, hostname: string, service: string): Promise<void> {
    await this.tunnel(accountId, `/${uuid(tunnelId)}/configurations`, "PUT", {
      config: { ingress: [{ hostname, service, originRequest: { noTLSVerify: true } }, { service: "http_status:404" }] },
    });
  }

  /** Clears stale connector sessions so Cloudflare lets a stopped tunnel be deleted straight away. */
  async clearTunnelConnections(accountId: string, tunnelId: string, timeoutMs?: number): Promise<void> {
    await this.orNull(() => this.tunnel(accountId, `/${uuid(tunnelId)}/connections`, "DELETE", undefined, timeoutMs));
  }

  async deleteTunnel(accountId: string, tunnelId: string, timeoutMs?: number): Promise<void> {
    await this.orNull(() => this.tunnel(accountId, `/${uuid(tunnelId)}`, "DELETE", undefined, timeoutMs));
  }

  async createZone(accountId: string, name: string): Promise<CfZone> {
    try {
      const { result } = await this.call("/zones", "POST", { name, account: { id: id(accountId) }, type: "full" });
      this.allowed.add(PERMISSIONS.zone.label);
      return parseZone(result);
    } catch (error) {
      // Cloudflare names the internal permission, which the token form does not show.
      if (!(error instanceof ProviderError) || !/account\.zone\.create/.test(error.message)) throw error;
      this.refused.add(PERMISSIONS.zone.label);
      throw new ProviderError("Cloudflare", `${TOKEN_LACKS}${PERMISSIONS.zone.label} for this account`, 403);
    }
  }
}
