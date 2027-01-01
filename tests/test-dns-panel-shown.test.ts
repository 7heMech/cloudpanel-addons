/**
 * The one rule no write may break: without an administrator's agreement, the
 * panel hostname shows nothing at Cloudflare that it did not show before. Goes
 * over what the zone holds and what is allowed, and looks after every request.
 * What a site wants otherwise is written all the same.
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
const ELSEWHERE = [["A", "198.51.100.9"]] as const;
/** Of the site, which is proxied then, though its profile wants that off. */
const TO_SITE = [["CNAME", "sub.example.com"]] as const;
const WEB = new Set<unknown>(["A", "AAAA", "CNAME"]);

const OWN = { none: null, proxied: [HERE, true], here: [HERE, false], elsewhere: [ELSEWHERE, false], cname: [TO_SITE, false] } as const;
const WILDCARD = { none: null, proxied: ["*.sub.example.com", true], here: ["*.sub.example.com", false], above: ["*.example.com", false], cname: ["*.sub.example.com", false] } as const;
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

/** What a resolver answers for the name from the zone's unproxied records, worked out apart from DNS's own code. */
function shown(records: Seen[], name = NAME): string[] {
  const exists = (name: string) => name === "example.com" || records.some((record) => record.name === name || String(record.name).endsWith(`.${name}`));
  const web = (name: string) => records.filter((record) => record.name === name && WEB.has(record.type));
  let at = web(name);
  if (!at.length && !exists(name)) {
    let parent = name;
    do parent = parent.slice(parent.indexOf(".") + 1); while (!exists(parent));
    at = web(`*.${parent}`);
  }
  return at.some((record) => record.proxied) ? [] : at.flatMap((record) => record.type === "CNAME" ? shown(records, String(record.content)) : [String(record.content)]);
}

const rows = (names: string[]) => names.flatMap((name) => [["A", "{ipv4}"], ["AAAA", "{ipv6}"]].map(([type, content]) => ({
  type, name, content, proxied: false, ttl: 1, priority: null, apexOnly: false,
})));

let count = 0;
async function arrange(own: keyof typeof OWN, wildcard: keyof typeof WILDCARD, below: boolean, rules: keyof typeof RULES, used: boolean, fresh = false) {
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
    addresses: () => ({ ipv4: HERE[0][1], ipv6: HERE[1][1] }),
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
  if (name) put(name, wildcard === "cname" ? TO_SITE : HERE, proxied!);
  if (own === "cname" || wildcard === "cname") put("sub.example.com", HERE, true);
  const txt = below ? cf.record("example.com", { type: "TXT", name: `_verify.app.${NAME}`, content: '"token=1"' }) : undefined;
  if (rules === "refused") cf.deniedPhases.add("http_config_settings");
  if (rules === "limit") cf.maxRules = { http_config_settings: 0 };
  return { cf, act, txt };
}

describe("what the panel hostname shows", () => {
  const keys = <T extends object>(table: T) => Object.keys(table) as (keyof T)[];
  for (const [verb, { args, input, new: fresh }] of Object.entries(VERBS)) {
    test(`is never more than before, by ${verb} and the check after it`, async () => {
      const broken: string[] = [];
      const unwritten: string[] = [];
      for (const own of keys(OWN)) for (const wildcard of keys(WILDCARD)) for (const below of [false, true]) for (const rules of keys(RULES)) for (const used of own === "none" && wildcard === "proxied" ? [false, true] : [false]) {
        if (input === "below" && !below) continue;
        // A record of its own hides the wildcard, so a CNAME is tried at one of them.
        if ((own === "cname" && wildcard !== "none") || (wildcard === "cname" && own !== "none")) continue;
        const combination = [own, wildcard, below ? "below" : "bare", rules, used ? "used" : "unused"].join(", ");
        const { cf, act, txt } = await arrange(own, wildcard, below, rules, used, fresh);
        const records = () => cf.recordsOf("example.com") as Seen[];
        const before = new Set(shown(records()));
        const more = (now: Seen[]) => shown(now).filter((content) => !before.has(content));
        let last = "start";
        const look = () => {
          if (more(records()).length) broken.push(`${combination}: ${more(records())} after ${last}`);
        };
        cf.failOn = (method, path) => { look(); last = `${method} ${path.split("/").at(-1)}`; return false; };
        // A refusal is an answer too; only what reached Cloudflare counts.
        await act(args, input === "below" ? { id: txt!.id } : input).catch((error) => { if (!(error instanceof ActionFailure)) throw error; });
        await act(["check"]);
        look();
        // Only what would show more may be left out, and nothing where the name can be proxied. A new site's wildcard can wait for a review of its own.
        const left = () => (fresh ? ["sub.example.com"] : ["sub.example.com", "*.sub.example.com"]).filter((name) => {
          const wanted = HERE.map(([type, content]) => ({ type, name, content, proxied: false }));
          const web = records().filter((record) => record.name === name && WEB.has(record.type));
          const written = web.length === wanted.length && web.every((record) => record.type !== "CNAME" && !record.proxied);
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
