// Fakes of the parts of Cloudflare's v4 API and Mailcow's API that DNS uses,
// answering in their documented shapes: Cloudflare's success/errors/result
// envelope with result_info pages and per-token access, and Mailcow's HTTP 200
// with `type: "danger"` for a refusal and `{}` for nothing found.
import type { ApiFetch } from "../../lib/provider-http";

export interface FakeToken {
  /** User tokens verify at /user/tokens/verify, account tokens at /accounts/:id/tokens/verify. */
  owner: "user" | "account";
  accounts: string[];
  status?: string;
  /** Whether it holds Account Settings Read, which /accounts needs. */
  listAccounts?: boolean;
  zoneEdit?: boolean;
  /** What the token reads at /user/tokens/:id or /accounts/:id/tokens/:id, in Cloudflare's shape; absent without API Tokens Read. */
  policies?: FakePolicy[];
  id?: string;
}

export interface FakePolicy {
  effect: "allow" | "deny";
  permission_groups: { id: string; name: string }[];
  resources: Record<string, string | Record<string, string>>;
}

/** A policy as Cloudflare returns it: permission groups by name, resources by key. */
export function policy(names: string[], resources: FakePolicy["resources"], effect: FakePolicy["effect"] = "allow"): FakePolicy {
  return { effect, permission_groups: names.map((name) => ({ id: hexId(), name })), resources };
}

interface Zone {
  id: string;
  name: string;
  status: string;
  name_servers: string[];
  account: { id: string; name: string };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

let serial = 0;
export const hexId = (): string => (++serial).toString(16).padStart(32, "a");
const uuidOf = (): string => hexId().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

/** Whether the token's policies name a permission group; a token without readable policies holds everything. */
function holds(token: FakeToken, group: string): boolean {
  return !token.policies || token.policies.some((entry) => entry.effect === "allow" && entry.permission_groups.some((permission) => permission.name === group));
}

export class FakeCloudflare {
  tokens = new Map<string, FakeToken>();
  accounts = new Map<string, string>();
  zones: Zone[] = [];
  records = new Map<string, Record<string, unknown>[]>();
  settings = new Map<string, string>();
  rulesets = new Map<string, { id: string; rules: Record<string, unknown>[] }>();
  calls: { method: string; path: string; token: string; body?: unknown }[] = [];
  /** After this many more calls, answer 429 with this Retry-After. */
  limit: { after: number; retryAfter: string } | null = null;
  /** Calls left of a limit of `of` in five minutes, sent with every reply as Cloudflare does. */
  quota: { left: number; of: number } | null = null;
  /** Refuse an update that changes a rule's ref, in case Cloudflare keeps the one a rule has. */
  keepsRefs = false;
  /** Phases whose rules the token may not read or write. */
  deniedPhases = new Set<string>();
  /** Phases whose rules the token may only read. */
  readOnlyPhases = new Set<string>();
  /** The plan's limit of rules, by phase. */
  maxRules: Record<string, number> = {};
  /** Per-hostname origin pulls: uploaded certificates, and each hostname's use of one. */
  originCerts = new Map<string, { id: string; zone: string; status: string; certificate: string }>();
  originHosts = new Map<string, { hostname: string; cert_id: string; enabled: boolean; status: string; cert_status: string; polls: number }>();
  /** How many reads of a hostname answer pending_deployment before active. */
  deployPolls = 0;
  identityProviders = new Map<string, { id: string; account: string; name: string; type: string }>();
  accessApps = new Map<string, Record<string, unknown> & { id: string; account: string }>();
  accessPolicies = new Map<string, Record<string, unknown> & { id: string; account: string }>();
  /** Tunnels, with the ingress each was given. `connected` is what the fixture's cloudflared sets; a connected tunnel cannot be deleted. */
  tunnels = new Map<string, { id: string; account: string; name: string; connected: boolean; config: unknown }>();
  /** Lets MX and TXT share a CNAME's name; off, any record there is refused. */
  cnameBesideOthers = false;
  /** Answer this request with a 500, once, to test what a failure leaves behind. */
  failOn: ((method: string, path: string) => boolean) | null = null;
  /** Carry this request out but answer 504, once, as a reply lost on the way back. */
  loseReplyOn: ((method: string, path: string) => boolean) | null = null;

  account(name: string): string {
    const id = hexId();
    this.accounts.set(id, name);
    return id;
  }

  token(value: string, token: FakeToken): void {
    this.tokens.set(value, { status: "active", listAccounts: true, id: hexId(), ...token });
  }

  zone(name: string, accountId: string, status = "active"): Zone {
    const zone = { id: hexId(), name, status, name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"], account: { id: accountId, name: this.accounts.get(accountId)! } };
    this.zones.push(zone);
    this.records.set(zone.id, []);
    return zone;
  }

  record(zoneName: string, record: Record<string, unknown>, accountId?: string): Record<string, unknown> {
    const zone = this.zones.find((candidate) => candidate.name === zoneName && (!accountId || candidate.account.id === accountId))!;
    const full = { id: hexId(), ttl: 1, proxied: false, comment: null, ...record };
    this.records.get(zone.id)!.push(full);
    return full;
  }

  recordsOf(zoneName: string): Record<string, unknown>[] {
    return this.records.get(this.zones.find((zone) => zone.name === zoneName)!.id)!;
  }

  writes(): { method: string; path: string }[] {
    return this.calls.filter((call) => call.method !== "GET");
  }

  private error(status: number, code: number, message: string): Response {
    return json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
  }

  private ok(result: unknown, info?: Record<string, number>): Response {
    return json({ success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) });
  }

  private page(items: unknown[], url: URL, max: number): Response {
    const page = Number(url.searchParams.get("page") ?? 1);
    const perPage = Number(url.searchParams.get("per_page") ?? 20);
    if (perPage > max) return this.error(400, 1004, "per_page must be at most " + max);
    const result = items.slice((page - 1) * perPage, page * perPage);
    return this.ok(result, { page, per_page: perPage, count: result.length, total_count: items.length, total_pages: Math.max(1, Math.ceil(items.length / perPage)) });
  }

  private zoneFor(id: string, token: FakeToken): Zone | Response {
    const zone = this.zones.find((candidate) => candidate.id === id);
    if (!zone) return this.error(404, 7003, "Could not route to /zones/" + id);
    if (!token.accounts.includes(zone.account.id)) return this.error(403, 9109, "Unauthorized to access requested resource");
    return zone;
  }

  /** Why a phase does not take `count` rules, or any change for 0. */
  private refusesRules(phase: string, count: number): Response | null {
    if (this.deniedPhases.has(phase) || this.readOnlyPhases.has(phase)) return this.error(403, 10000, "Authentication error");
    return count > (this.maxRules[phase] ?? Infinity) ? this.error(400, 20217, `exceeded maximum number of rules in the phase ${phase}`) : null;
  }

  /** Where one of `after`, `before` and `index` puts a rule among the others; an empty ID is the end or the start. */
  private ruleIndex(others: Record<string, unknown>[], position: Record<string, unknown>): number | null {
    const [[kind, value] = [], ...more] = Object.entries(position);
    if (more.length) return null;
    if (kind === "index") return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= others.length + 1 ? Number(value) - 1 : null;
    if (kind !== "after" && kind !== "before") return null;
    if (value === "") return kind === "after" ? others.length : 0;
    const at = others.findIndex((rule) => rule.id === value);
    return at < 0 ? null : kind === "after" ? at + 1 : at;
  }

  private writeRecord(zone: Zone, body: Record<string, unknown>, id?: string): Response {
    const records = this.records.get(zone.id)!;
    const name = String(body.name);
    if (name !== zone.name && !name.endsWith(`.${zone.name}`)) return this.error(400, 9005, "Content for record is invalid");
    const others = records.filter((record) => record.name === name && record.id !== id);
    const clashes = (type: unknown) => !this.cnameBesideOthers || ["A", "AAAA", "CNAME", "NS"].includes(String(type));
    if (body.type === "CNAME" && others.some((record) => clashes(record.type))) return this.error(400, 81053, "An A, AAAA, or CNAME record with that host already exists.");
    if (clashes(body.type) && others.some((record) => record.type === "CNAME")) return this.error(400, 81054, "A CNAME record with that host already exists.");
    if ("proxied" in body && !["A", "AAAA", "CNAME"].includes(String(body.type))) return this.error(400, 9004, "This record type cannot be proxied.");
    const record: Record<string, unknown> = { ...(id ? records.find((candidate) => candidate.id === id) : { comment: null }), ...body, id: id ?? hexId() };
    if (body.type === "SRV") {
      const data = body.data as Record<string, number | string>;
      record.priority = data.priority;
      record.content = `${data.weight} ${data.port} ${data.target}`;
    }
    if (body.type === "CAA") {
      const data = body.data as Record<string, number | string>;
      record.content = `${data.flags} ${data.tag} "${data.value}"`;
    }
    if (records.some((candidate) => candidate.id !== record.id && candidate.type === record.type && candidate.name === record.name && candidate.content === record.content)) {
      return this.error(400, 81058, "An identical record already exists.");
    }
    if (body.proxied) record.ttl = 1;
    this.records.set(zone.id, [...records.filter((candidate) => candidate.id !== record.id), record]);
    return this.ok(record);
  }

  private originPulls(token: FakeToken, zone: Zone, method: string, rest: string, body: Record<string, unknown> | undefined): Response {
    if (!holds(token, "SSL and Certificates Write")) return this.error(403, 10000, "Authentication error");
    const cert = /^\/origin_tls_client_auth\/hostnames\/certificates(?:\/([^/]+))?$/.exec(rest);
    if (cert) {
      if (method === "POST") {
        if (!String(body!.certificate).includes("BEGIN CERTIFICATE") || !String(body!.private_key).includes("PRIVATE KEY")) return this.error(400, 1406, "invalid certificate");
        const entry = { id: uuidOf(), zone: zone.id, status: "pending_deployment", certificate: String(body!.certificate) };
        this.originCerts.set(entry.id, entry);
        return this.ok({ ...entry, issuer: "clp-addons panel gate" });
      }
      if (!cert[1] && method === "GET") {
        const items = [...this.originCerts.values()].filter((item) => item.zone === zone.id);
        return this.ok(items, { page: 1, per_page: 1000, count: items.length, total_count: items.length });
      }
      const entry = this.originCerts.get(cert[1] ?? "");
      if (!entry || entry.zone !== zone.id) return this.error(404, 1400, "certificate not found");
      if (method === "GET") return this.ok(entry);
      if (method === "DELETE") {
        if ([...this.originHosts.values()].some((host) => host.cert_id === entry.id)) return this.error(400, 1402, "the certificate is in use");
        this.originCerts.delete(entry.id);
        return this.ok(entry);
      }
    }
    if (rest === "/origin_tls_client_auth/hostnames" && method === "PUT") {
      const result = (body!.config as { hostname: string; cert_id: string; enabled: boolean | null }[]).map((item) => {
        const key = `${zone.id}:${item.hostname}`;
        if (!this.originCerts.has(item.cert_id)) return null;
        if (item.enabled === null) {
          this.originHosts.delete(key);
          return { hostname: item.hostname, cert_id: item.cert_id, enabled: null, status: "pending_deletion", cert_status: "active" };
        }
        const host = { hostname: item.hostname, cert_id: item.cert_id, enabled: item.enabled, status: "pending_deployment", cert_status: "pending_deployment", polls: 0 };
        this.originHosts.set(key, host);
        return host;
      });
      if (result.includes(null)) return this.error(400, 1404, "certificate not found");
      return this.ok(result);
    }
    const host = /^\/origin_tls_client_auth\/hostnames\/([^/]+)$/.exec(rest);
    if (host && method === "GET") {
      const entry = this.originHosts.get(`${zone.id}:${decodeURIComponent(host[1]!)}`);
      if (!entry) return this.error(404, 1401, "hostname not found");
      if (entry.polls++ >= this.deployPolls) {
        entry.status = "active";
        entry.cert_status = "active";
        this.originCerts.get(entry.cert_id)!.status = "active";
      }
      const { polls: _, ...shown } = entry;
      return this.ok(shown);
    }
    return this.error(404, 7000, "No route for that URI");
  }

  private tunnel(token: FakeToken, method: string, account: string, tunnelId: string | undefined, rest: string, url: URL, body: Record<string, unknown> | undefined): Response {
    if (!token.accounts.includes(account)) return this.error(403, 9109, "Unauthorized to access requested resource");
    if (!holds(token, "Cloudflare Tunnel Write")) return this.error(403, 10000, "Authentication error");
    const shown = (tunnel: { id: string; name: string; connected: boolean }) => ({ id: tunnel.id, name: tunnel.name, status: tunnel.connected ? "healthy" : "inactive", config_src: "cloudflare", deleted_at: null });
    if (!tunnelId) {
      if (method === "GET") {
        const name = url.searchParams.get("name");
        return this.ok([...this.tunnels.values()].filter((tunnel) => tunnel.account === account && (!name || tunnel.name === name)).map(shown));
      }
      const tunnel = { id: uuidOf(), account, name: String(body!.name), connected: false, config: null };
      this.tunnels.set(tunnel.id, tunnel);
      return this.ok(shown(tunnel));
    }
    const tunnel = this.tunnels.get(tunnelId);
    if (!tunnel || tunnel.account !== account) return this.error(404, 1003, "Tunnel not found");
    if (rest === "/token" && method === "GET") return this.ok(Buffer.from(JSON.stringify({ t: tunnel.id })).toString("base64"));
    if (rest === "/configurations" && method === "PUT") {
      tunnel.config = body!.config;
      return this.ok({ tunnel_id: tunnel.id, version: 1, config: body!.config });
    }
    if (rest === "/connections" && method === "DELETE") {
      tunnel.connected = false;
      return this.ok({});
    }
    if (!rest && method === "GET") return this.ok(shown(tunnel));
    if (!rest && method === "DELETE") {
      if (tunnel.connected) return this.error(400, 1022, "Cannot delete tunnel because it has active connections.");
      this.tunnels.delete(tunnel.id);
      return this.ok(shown(tunnel));
    }
    return this.error(405, 10000, "method not allowed");
  }

  /** Cloudflare's batch: deletes, then posts, all or nothing. */
  private batch(zone: Zone, body: { deletes?: { id: string }[]; posts?: Record<string, unknown>[] }): Response {
    const before = this.records.get(zone.id)!;
    const gone = new Set((body.deletes ?? []).map(({ id }) => id));
    if ([...gone].some((id) => !before.some((record) => record.id === id))) return this.error(404, 81044, "Record does not exist.");
    this.records.set(zone.id, before.filter((record) => !gone.has(String(record.id))));
    for (const post of body.posts ?? []) {
      const reply = this.writeRecord(zone, post);
      if (reply.status >= 400) {
        this.records.set(zone.id, before);
        return reply;
      }
    }
    return this.ok({ deletes: [...gone].map((id) => ({ id })), posts: this.records.get(zone.id)!.slice(before.length - gone.size) });
  }

  private access(token: FakeToken, method: string, account: string, kind: string, id: string | undefined, url: URL, body: Record<string, unknown> | undefined): Response {
    if (!token.accounts.includes(account)) return this.error(403, 9109, "Unauthorized to access requested resource");
    const group = kind === "identity_providers" ? "Access: Organizations, Identity Providers, and Groups Write" : "Access: Apps and Policies Write";
    if (!holds(token, group)) return this.error(403, 10000, "Authentication error");
    const store = (kind === "identity_providers" ? this.identityProviders : kind === "apps" ? this.accessApps : this.accessPolicies) as Map<string, Record<string, unknown> & { id: string; account: string }>;
    const strip = ({ account: _, ...rest }: Record<string, unknown>) => rest;
    if (!id) {
      if (method === "GET") {
        const domain = url.searchParams.get("domain");
        const items = [...store.values()].filter((item) => item.account === account && (!domain || item.domain === domain)).map(strip);
        return this.ok(items, { page: 1, per_page: 1000, count: items.length, total_count: items.length });
      }
      if (method === "POST") {
        const item = { ...body!, id: uuidOf(), account };
        store.set(item.id, item);
        return this.ok(strip(item));
      }
    }
    const item = store.get(id ?? "");
    if (!item || item.account !== account) return this.error(404, 12130, "not found");
    if (method === "GET") return this.ok(strip(item));
    if (method === "PUT") {
      const next = { ...body!, id: item.id, account };
      store.set(item.id, next);
      return this.ok(strip(next));
    }
    if (method === "DELETE") {
      if (kind === "policies" && [...this.accessApps.values()].some((app) => (app.policies as { id: string }[] | undefined)?.some((entry) => entry.id === item.id))) {
        return this.error(400, 12131, "policy is in use by an application");
      }
      store.delete(item.id);
      return this.ok({ id: item.id });
    }
    return this.error(405, 10000, "method not allowed");
  }

  fetch: ApiFetch = async (address, init) => {
    const lost = this.loseReplyOn?.(init.method ?? "GET", new URL(address).pathname.replace("/client/v4", ""));
    const response = await this.route(address, init);
    if (this.quota) {
      this.quota.left = Math.max(0, this.quota.left - 1);
      response.headers.set("Ratelimit", `"default";r=${this.quota.left};t=60`);
      response.headers.set("Ratelimit-Policy", `"default";q=${this.quota.of};w=300`);
    }
    if (!lost) return response;
    this.loseReplyOn = null;
    return this.error(504, 1000, "Gateway timeout");
  };

  private route: ApiFetch = async (address, init) => {
    const url = new URL(address);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const bearer = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    const path = url.pathname.replace("/client/v4", "");
    this.calls.push({ method, path, token: bearer, body });
    if (init.redirect !== "error") throw new Error("redirects must be refused");
    if (this.limit) {
      if (this.limit.after <= 0) return json({ success: false, errors: [{ code: 971, message: "Please wait and consider throttling your request speed" }] }, 429, { "Retry-After": this.limit.retryAfter });
      this.limit.after--;
    }
    const token = this.tokens.get(bearer);
    if (!token) return this.error(401, 10000, "Authentication error");
    if (this.failOn?.(method, path)) {
      this.failOn = null;
      return this.error(500, 1000, "Internal error");
    }

    if (path === "/user/tokens/verify") {
      return token.owner === "user" ? this.ok({ id: token.id, status: token.status }) : this.error(401, 1000, "Invalid API Token");
    }
    const accountVerify = /^\/accounts\/([^/]+)\/tokens\/verify$/.exec(path);
    if (accountVerify) {
      return token.owner === "account" && token.accounts.includes(accountVerify[1]!) ? this.ok({ id: token.id, status: token.status }) : this.error(401, 1000, "Invalid API Token");
    }
    const details = /^(?:\/user|\/accounts\/([^/]+))\/tokens\/([^/]+)$/.exec(path);
    if (details && method === "GET") {
      const owned = token.owner === "user" ? !details[1] : token.accounts.includes(details[1] ?? "");
      if (!owned || details[2] !== token.id) return this.error(404, 1003, "Token not found");
      if (!token.policies) return this.error(403, 9109, "Unauthorized to access requested resource");
      return this.ok({ id: token.id, name: "CloudPanel DNS", status: token.status, policies: token.policies });
    }
    if (path === "/accounts") {
      if (!token.listAccounts) return this.error(403, 9109, "Unauthorized to access requested resource");
      return this.page(token.accounts.map((id) => ({ id, name: this.accounts.get(id), type: "standard" })), url, 50);
    }
    if (path === "/zones" && method === "GET") {
      return this.page(this.zones.filter((zone) => token.accounts.includes(zone.account.id)), url, 50);
    }
    if (path === "/zones" && method === "POST") {
      const account = (body!.account as { id: string }).id;
      if (!token.zoneEdit || !token.accounts.includes(account)) return this.error(403, 9109, "Unauthorized to access requested resource");
      if (this.zones.some((zone) => zone.name === body!.name && zone.account.id === account)) return this.error(400, 1061, "already exists");
      return this.ok(this.zone(String(body!.name), account, "pending"));
    }

    const access = /^\/accounts\/([^/]+)\/access\/(identity_providers|apps|policies)(?:\/([^/]+))?$/.exec(path);
    if (access) return this.access(token, method, access[1]!, access[2]!, access[3], url, body);

    const tunnel = /^\/accounts\/([^/]+)\/cfd_tunnel(?:\/([^/]+))?(\/.*)?$/.exec(path);
    if (tunnel) return this.tunnel(token, method, tunnel[1]!, tunnel[2], tunnel[3] ?? "", url, body);

    const zoneMatch = /^\/zones\/([^/]+)(\/.*)$/.exec(path);
    if (!zoneMatch) return this.error(404, 7000, "No route for that URI");
    const zone = this.zoneFor(zoneMatch[1]!, token);
    if (zone instanceof Response) return zone;
    const rest = zoneMatch[2]!;

    if (rest === "/dns_records/batch" && method === "POST") return this.batch(zone, body!);
    const record = /^\/dns_records(?:\/([^/]+))?$/.exec(rest);
    if (record) {
      if (method === "GET") return this.page(this.records.get(zone.id)!, url, 5_000_000);
      if (method === "POST") return this.writeRecord(zone, body!);
      if (!this.records.get(zone.id)!.some((candidate) => candidate.id === record[1])) return this.error(404, 81044, "Record does not exist.");
      if (method === "PATCH") return this.writeRecord(zone, body!, record[1]);
      if (method === "DELETE") {
        this.records.set(zone.id, this.records.get(zone.id)!.filter((candidate) => candidate.id !== record[1]));
        return this.ok({ id: record[1] });
      }
    }
    if (rest.startsWith("/origin_tls_client_auth/")) return this.originPulls(token, zone, method, rest, body);
    const setting = /^\/settings\/([a-z_]+)$/.exec(rest);
    if (setting) {
      const key = `${zone.id}:${setting[1]}`;
      if (method === "PATCH") this.settings.set(key, String(body!.value));
      return this.ok({ id: setting[1], value: this.settings.get(key) ?? (setting[1] === "ssl" ? "full" : "off"), editable: true });
    }
    const entrypoint = /^\/rulesets\/phases\/([a-z_]+)\/entrypoint$/.exec(rest);
    if (entrypoint && this.deniedPhases.has(entrypoint[1]!)) return this.error(403, 10000, "Authentication error");
    if (entrypoint && method === "GET") {
      const ruleset = this.rulesets.get(`${zone.id}:${entrypoint[1]}`);
      return ruleset ? this.ok({ ...ruleset, phase: entrypoint[1], kind: "zone" }) : this.error(404, 10003, `could not find entrypoint ruleset in the '${entrypoint[1]}' phase`);
    }
    if (rest === "/rulesets" && method === "POST") {
      const key = `${zone.id}:${body!.phase}`;
      const refused = this.refusesRules(String(body!.phase), (body!.rules as unknown[]).length);
      if (refused) return refused;
      if (this.rulesets.has(key)) return this.error(400, 20217, "A similar configuration with rules already exists and overwriting will have unintended consequences.");
      const ruleset = { id: hexId(), rules: (body!.rules as Record<string, unknown>[]).map((rule) => ({ ...rule, id: hexId() })) };
      this.rulesets.set(key, ruleset);
      return this.ok(ruleset);
    }
    const rule = /^\/rulesets\/([^/]+)\/rules(?:\/([^/]+))?$/.exec(rest);
    if (rule) {
      const [key, ruleset] = [...this.rulesets.entries()].find(([key, set]) => key.startsWith(zone.id) && set.id === rule[1]) ?? [];
      if (!key || !ruleset) return this.error(404, 10003, "ruleset not found");
      const refused = this.refusesRules(key.slice(zone.id.length + 1), method === "POST" ? ruleset.rules.length + 1 : 0);
      if (refused) return refused;
      if (method === "POST") {
        const id = hexId();
        ruleset.rules.push({ ...body, id, ref: body!.ref ?? id });
      } else if (method === "PATCH") {
        const current = ruleset.rules.find((candidate) => candidate.id === rule[2]);
        if (!current) return this.error(404, 10003, "rule not found");
        if (this.keepsRefs && body!.ref !== undefined && body!.ref !== current.ref) return this.error(400, 20021, "the rule's ref cannot be changed");
        const { position, ...changed } = body!;
        const next = { ...changed, id: rule[2], ref: body!.ref ?? current.ref };
        if (!position) ruleset.rules = ruleset.rules.map((candidate) => candidate === current ? next : candidate);
        else {
          const others = ruleset.rules.filter((candidate) => candidate !== current);
          const at = this.ruleIndex(others, position as Record<string, unknown>);
          if (at === null) return this.error(400, 20021, "invalid rule position");
          ruleset.rules = [...others.slice(0, at), next, ...others.slice(at)];
        }
      } else if (method === "DELETE") {
        if (!ruleset.rules.some((candidate) => candidate.id === rule[2])) return this.error(404, 10003, "rule not found");
        ruleset.rules = ruleset.rules.filter((candidate) => candidate.id !== rule[2]);
      }
      return this.ok(ruleset);
    }
    return this.error(404, 7000, "No route for that URI");
  };
}

export const MAILCOW_KEY = "MC-0123456789ABCDEF-0123456789";

export class FakeMailcow {
  domains = new Set<string>();
  dkim = new Map<string, { dkim_selector: string; dkim_txt: string; pubkey: string; length: string; privkey: string }>();
  mailboxes = new Map<string, { sender_acl?: string[] }>();
  calls: { method: string; path: string; body?: unknown }[] = [];
  /** Mailcow versions before sender_acl was reported. */
  reportsAcl = true;
  apiKey = MAILCOW_KEY;

  key(domain: string, selector = "dkim", publicKey = Buffer.from(`key-of-${domain}`.repeat(12)).toString("base64")): void {
    this.dkim.set(domain, { dkim_selector: selector, pubkey: publicKey, dkim_txt: `v=DKIM1;k=rsa;t=s;s=email;p=${publicKey}`, length: "2048", privkey: "" });
  }

  writes(): { method: string; path: string; body?: unknown }[] {
    return this.calls.filter((call) => call.method !== "GET");
  }

  fetch: ApiFetch = async (address, init) => {
    const url = new URL(address);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const path = url.pathname.replace("/api/v1", "");
    this.calls.push({ method, path, body });
    if (new Headers(init.headers).get("x-api-key") !== this.apiKey) return json({ type: "error", msg: "authentication failed" }, 401);
    const success = (msg: string[]) => json([{ type: "success", log: ["fake", body], msg }]);
    const danger = (msg: string[]) => json([{ type: "danger", log: ["fake", body], msg }]);

    const get = /^\/get\/(domain|dkim|mailbox)\/(.+)$/.exec(path);
    if (get && method === "GET") {
      const name = decodeURIComponent(get[2]!);
      if (get[1] === "domain") return json(this.domains.has(name) ? { domain_name: name, active: "1", mboxes_in_domain: 0 } : {});
      if (get[1] === "dkim") return json(this.dkim.get(name) ?? {});
      const box = this.mailboxes.get(name);
      if (!box) return json({});
      return json({ username: name, active: "1", ...(this.reportsAcl ? { sender_acl: box.sender_acl ?? [] } : {}) });
    }
    if (method !== "POST") return json({ type: "error", msg: "only POST is allowed here" }, 405);
    if (path === "/add/domain") {
      if (this.domains.has(String(body!.domain))) return danger(["domain_exists", String(body!.domain)]);
      if (body!.key_size !== 0) throw new Error("the addon must stop Mailcow generating its own DKIM key");
      this.domains.add(String(body!.domain));
      return json([{ type: "success", msg: ["rl_saved", body!.domain] }, { type: "success", msg: ["domain_added", body!.domain] }]);
    }
    if (path === "/add/dkim") {
      if (![1024, 2048, 3072, 4096].includes(Number(body!.key_size))) return danger(["dkim_key_length_invalid"]);
      this.key(String(body!.domains), String(body!.dkim_selector));
      return success(["dkim_added", String(body!.domains)]);
    }
    if (path === "/add/dkim_duplicate") {
      const source = this.dkim.get(String(body!.from_domain));
      if (!source) return danger(["dkim_domain_or_sel_invalid", String(body!.from_domain)]);
      this.dkim.set(String(body!.to_domain), { ...source });
      return success(["dkim_duplicated", String(body!.from_domain), String(body!.to_domain)]);
    }
    if (path === "/edit/mailbox") {
      const items = body!.items as string[];
      const acl = (body!.attr as { sender_acl: string[] }).sender_acl;
      const box = this.mailboxes.get(items[0]!);
      if (!box) return danger(["access_denied"]);
      // Mailcow skips a domain it does not host, with a danger entry, and keeps the rest.
      const valid = acl.filter((entry) => entry === "*" || !entry.startsWith("@") || this.domains.has(entry.slice(1)));
      box.sender_acl = valid;
      return valid.length === acl.length ? success(["mailbox_modified", items[0]!]) : danger(["sender_acl_invalid"]);
    }
    return json({ type: "error", msg: "route not found" }, 404);
  };
}

/** One fetch for both fakes, by host, the way the real one reaches two servers. */
export function routed(cloudflare: FakeCloudflare, mailcow: FakeMailcow): ApiFetch {
  return (address, init) => new URL(address).host === "api.cloudflare.com" ? cloudflare.fetch(address, init) : mailcow.fetch(address, init);
}
