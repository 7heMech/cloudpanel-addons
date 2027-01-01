/**
 * The two rules no write may break without an administrator's agreement: the
 * panel hostname shows nothing at Cloudflare that it did not show before, and
 * it does not leave a Cloudflare Tunnel. Goes over what the zone holds and what
 * is allowed, and looks after every request. What a site wants otherwise is
 * written all the same.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDnsAction } from "../addons/dns/action";
import type { PanelSite } from "../addons/dns/engine";
import { seededPolicy } from "../addons/dns/presets";
import { ActionFailure } from "../lib/action";
import { FakeCloudflare, FakeMailcow, routed } from "./fixtures/dns-api";

const TOKEN = "cf-agency-token-0123456789abcdef";
const NAME = "panel.sub.example.com";
const START = Date.parse("2026-10-18T10:00:00Z");
const HERE = [["A", "203.0.113.10"], ["AAAA", "2001:db8::10"]] as const;
/** This server's addresses once they changed, with its records still at the old ones. */
const MOVED = [["A", "203.0.113.20"], ["AAAA", "2001:db8::20"]] as const;
const ELSEWHERE = [["A", "198.51.100.9"]] as const;
const TUNNEL = [["CNAME", "0b0e7a5e.cfargotunnel.com"]] as const;
/** Of the site, which is proxied then, though its profile wants that off. */
const TO_SITE = [["CNAME", "sub.example.com"]] as const;
const WEB = new Set<unknown>(["A", "AAAA", "CNAME"]);

const OWN = { none: null, proxied: [HERE, true], here: [HERE, false], elsewhere: [ELSEWHERE, false], cname: [TO_SITE, false] } as const;
const WILDCARD = { none: null, proxied: ["*.sub.example.com", true], here: ["*.sub.example.com", false], above: ["*.example.com", false], cname: ["*.sub.example.com", false], tunnel: ["*.sub.example.com", true] } as const;
const RULES = { allowed: [], refused: ["denied"], limit: ["full"] } as const;
/** Each writes without a review. `new` has CloudPanel create the site whose profile has an unproxied wildcard over the name. */
const VERBS: Record<string, { args: string[]; input?: unknown; new?: true }> = {
  check: { args: ["check"] },
  "sync-sites": { args: ["sync-sites"], new: true },
  provision: { args: ["provision", "--domain=sub.example.com"], new: true },
  "site-sync": { args: ["site-sync", "--domain=sub.example.com"] },
  "site-txt-add": { args: ["site-txt-add", `--domain=app.${NAME}`], input: { name: `_new.app.${NAME}`, content: "token=2" } },
  "site-txt-delete": { args: ["site-txt-delete", `--domain=app.${NAME}`], input: "below" },
  "sync-panel-host": { args: ["sync-panel-host"] },
};

const root = mkdtempSync(join(tmpdir(), "dns-panel-shown-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Seen = { type?: unknown; name?: unknown; content?: unknown; proxied?: unknown };

/** The web records that answer for the name, worked out apart from DNS's own code. */
function answers(records: Seen[], name: string): Seen[] {
  const exists = (name: string) => name === "example.com" || records.some((record) => record.name === name || String(record.name).endsWith(`.${name}`));
  const web = (name: string) => records.filter((record) => record.name === name && WEB.has(record.type));
  if (exists(name)) return web(name);
  let parent = name;
  do parent = parent.slice(parent.indexOf(".") + 1); while (!exists(parent));
  return web(`*.${parent}`);
}

const onTunnel = (records: Seen[]): boolean => answers(records, NAME).some(({ content }) => content === TUNNEL[0][1]);

/** What a resolver answers for the name from the zone's unproxied records. */
function shown(records: Seen[], name = NAME): string[] {
  const at = answers(records, name);
  return at.some((record) => record.proxied) ? [] : at.flatMap((record) => record.type === "CNAME" ? shown(records, String(record.content)) : [String(record.content)]);
}

const rows = (names: string[]) => names.flatMap((name) => [["A", "{ipv4}"], ["AAAA", "{ipv6}"]].map(([type, content]) => ({
  type, name, content, proxied: false, ttl: 1, priority: null, apexOnly: false,
})));

let count = 0;
async function arrange(own: keyof typeof OWN, wildcard: keyof typeof WILDCARD, below: boolean, rules: keyof typeof RULES, used: boolean, moved: boolean, fresh = false) {
  const dir = join(root, String(++count));
  mkdirSync(join(dir, "state"), { recursive: true, mode: 0o700 });
  const cf = new FakeCloudflare();
  const agency = cf.account("Agency");
  cf.token(TOKEN, { owner: "user", accounts: [agency], zoneEdit: true });
  cf.zone("example.com", agency);
  const site = (id: number, domain: string, createdAt = START - 86_400_000): PanelSite => ({ id, domain, type: "php", createdAt, selfSigned: false, cloudflareOnly: false });
  const sites = [site(1, `app.${NAME}`), site(2, "sub.example.com")];
  const options = {
    paths: { configFile: join(dir, "dns.conf"), stateDir: join(dir, "state"), smtpConfig: join(dir, "smtp.json"), lockFile: join(dir, "dns.lock"), panelDb: join(dir, "db.sq3"), rootUid: process.getuid!(), clpctl: "/bin/false" },
    processUid: 0, fetch: routed(cf, new FakeMailcow()), sites: () => sites,
    addresses: () => { const [[, ipv4], [, ipv6]] = moved ? MOVED : HERE; return { ipv4, ipv6 }; },
    customDomain: () => used ? { name: NAME, issued: false } : undefined, now: () => START,
  };
  writeFileSync(options.paths.configFile, "enabled");
  const act = (args: string[], input?: unknown) => executeDnsAction(args, { ...options, ...input !== undefined && { input: JSON.stringify(input) } });
  await act(["save-connection"], { token: TOKEN });
  const policy = seededPolicy();
  const profile = (id: string, names: string[]) => ({ id, name: id, role: "http", mailcow: false, records: rows(names) });
  writeFileSync(join(dir, "state", "policy.json"), JSON.stringify({
    ...policy, profiles: [...policy.profiles, profile("wild", ["{domain}", "*.{domain}"]), profile("plain", ["{domain}"])], automatic: true, panelHost: NAME, knownSiteIds: fresh ? [1] : [1, 2], defaultHttpProfileId: "wild",
    assignments: { [`app.${NAME}`]: { http: "plain", mail: null }, ...!fresh && { "sub.example.com": { http: "wild", mail: null } } },
  }), { mode: 0o600 });
  if (fresh) sites[1] = site(2, "sub.example.com", START);

  const put = (name: string, records: readonly (readonly [string, string])[], proxied: boolean) => {
    for (const [type, content] of records) cf.record("example.com", { type, name, content, proxied });
  };
  const [ownRecords, ownProxied] = OWN[own] ?? [[], false];
  put(NAME, ownRecords, ownProxied);
  const [name, proxied] = WILDCARD[wildcard] ?? [];
  if (name) put(name, wildcard === "cname" ? TO_SITE : wildcard === "tunnel" ? TUNNEL : HERE, proxied!);
  if (own === "cname" || wildcard === "cname") put("sub.example.com", HERE, true);
  const txt = below ? cf.record("example.com", { type: "TXT", name: `_verify.app.${NAME}`, content: '"token=1"' }) : undefined;
  if (rules === "refused") cf.deniedPhases.add("http_config_settings");
  if (rules === "limit") cf.maxRules = { http_config_settings: 0 };
  return { cf, act, txt };
}

/** Whether CloudPanel uses the name already, and whether this server's addresses changed, where that can matter. */
function variants(own: keyof typeof OWN, wildcard: keyof typeof WILDCARD, rules: keyof typeof RULES): [used: boolean, moved: boolean][] {
  const served = own === "none" && (wildcard === "proxied" || wildcard === "tunnel");
  const old = (own === "none" || own === "here") && (wildcard === "none" || wildcard === "here" || wildcard === "proxied") && rules !== "limit";
  return [[false, false], ...served ? [[true, false] as [boolean, boolean]] : [], ...old ? [[false, true] as [boolean, boolean]] : []];
}

describe("what the panel hostname shows", () => {
  const keys = <T extends object>(table: T) => Object.keys(table) as (keyof T)[];
  for (const [verb, { args, input, new: fresh }] of Object.entries(VERBS)) {
    test(`is never more than before, nor off a tunnel, by ${verb} and the check after it`, async () => {
      const broken: string[] = [];
      const unwritten: string[] = [];
      for (const own of keys(OWN)) for (const wildcard of keys(WILDCARD)) for (const below of [false, true]) for (const rules of keys(RULES)) for (const [used, moved] of variants(own, wildcard, rules)) {
        if (input === "below" && !below) continue;
        // A record of its own hides the wildcard, so a CNAME is tried at one of them.
        if ((own === "cname" && wildcard !== "none") || ((wildcard === "cname" || wildcard === "tunnel") && own !== "none")) continue;
        const combination = [own, wildcard, below ? "below" : "bare", rules, used ? "used" : "unused", moved ? "moved" : "still"].join(", ");
        const { cf, act, txt } = await arrange(own, wildcard, below, rules, used, moved, fresh);
        const records = () => cf.recordsOf("example.com") as Seen[];
        const before = new Set(shown(records()));
        const tunneled = onTunnel(records());
        const more = (now: Seen[]) => shown(now).filter((content) => !before.has(content));
        let last = "start";
        const look = () => {
          if (more(records()).length) broken.push(`${combination}: ${more(records())} after ${last}`);
          if (tunneled && !onTunnel(records())) broken.push(`${combination}: off the tunnel after ${last}`);
        };
        cf.failOn = (method, path) => { look(); last = `${method} ${path.split("/").at(-1)}`; return false; };
        // A refusal is an answer too; only what reached Cloudflare counts.
        await act(args, input === "below" ? { id: txt!.id } : input).catch((error) => { if (!(error instanceof ActionFailure)) throw error; });
        await act(["check"]);
        look();
        // The site's whole plan ends the tunnel's wildcard, and waits.
        if (wildcard === "tunnel") continue;
        // Only what would show more may be left out, and nothing where the name can be proxied. A new site's wildcard can wait for a review of its own.
        const left = () => (fresh ? ["sub.example.com"] : ["sub.example.com", "*.sub.example.com"]).filter((name) => {
          const wanted = (moved ? MOVED : HERE).map(([type, content]) => ({ type, name, content, proxied: false }));
          const web = records().filter((record) => record.name === name && WEB.has(record.type));
          const written = web.length === wanted.length && wanted.every(({ type, content }) => web.some((record) => record.type === type && record.content === content && !record.proxied));
          return !written && (rules === "allowed" || !more([...records().filter((record) => !web.includes(record)), ...wanted]).length);
        });
        // What was written last can have settled it.
        if (left().length) await act(["check"]);
        unwritten.push(...left().map((name) => `${combination}: ${name}`));
      }
      expect([...new Set(broken)]).toEqual([]);
      expect(unwritten).toEqual([]);
    });
  }
});
