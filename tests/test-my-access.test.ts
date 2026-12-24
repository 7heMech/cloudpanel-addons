import { expect, test } from "bun:test";
import { DNS_TARGETS } from "../addons/dns/inject/nameservers";
import { GIT_TARGETS } from "../addons/git/inject/targets";
import { STAGER_TARGETS } from "../addons/stager/inject/targets";
import type { AddonTarget } from "../lib/addon-target";

const DOMAIN = "shop.example.test";

function scriptOf(targets: AddonTarget[], slug: string): string {
  const html = targets.find((target) => target.slug === slug)!.snippet("/addons/x");
  return /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
}

/** Runs injected scripts one after another in one page, and returns what they asked for. */
async function page(scripts: string[], replies: Record<string, unknown>, options: { admin?: boolean } = {}) {
  const fetched: string[] = [];
  const window = {};
  const element = (): any => ({
    dataset: { domain: DOMAIN }, style: {}, childNodes: [], hidden: true, textContent: "", removed: false,
    getAttribute: (name: string) => (name === "data-domain" ? DOMAIN : null),
    hasAttribute: (name: string) => name !== "data-admin" || options.admin === true,
    setAttribute() {}, addEventListener() {}, removeAttribute() { this.hidden = false; }, remove() { this.removed = true; },
    appendChild(child: any) { this.childNodes.push(child); return child; },
    insertBefore(child: any) { this.childNodes.unshift(child); return child; },
  });
  const box = element();
  const link = element();
  const document = {
    cookie: "", head: element(), currentScript: { previousElementSibling: box }, createElement: element, createTextNode: element,
    getElementById: () => null, querySelector: () => link, querySelectorAll: () => [link],
  };
  const fetch = async (url: string) => {
    fetched.push(url);
    const reply = replies[url.split("?")[0]!];
    return { ok: reply !== undefined, json: async () => reply };
  };
  for (const script of scripts) new Function("window", "document", "fetch", script)(window, document, fetch);
  await Bun.sleep(5);
  return { fetched, box, link };
}

const access = (grants: object, over = {}) => ({ "/addons/api/my-access": { ok: true, data: { admin: false, domainOwned: true, grants, ...over } } });
const NAMESERVERS = scriptOf(DNS_TARGETS, "site-nameservers");
const status = { ok: true, data: { zone: "example.test", status: "pending", nameServers: ["ns1.example.net"], certificate: "manual" } };
const detail = { ok: true, data: { connected: true, httpRole: "web", zone: { name: "example.test", status: "active", nameServers: [] } } };
const mine = `/addons/api/my-access?domain=${DOMAIN}`;

test("scripts of different addons on one page share one access answer", async () => {
  const scripts = [scriptOf(GIT_TARGETS, "site-list-script"), scriptOf(STAGER_TARGETS, "site-list-script")];
  const allowed = await page(scripts, access({ git: "off", stager: "write" }));
  expect(allowed.fetched).toEqual(["/addons/api/my-access"]);
  expect(allowed.link.hidden).toBe(false);
  // Refused or unanswered, every one of them hides what it would have offered.
  for (const replies of [access({ git: "off", stager: "off" }), {}]) {
    for (const script of scripts) expect((await page([script], replies)).link).toMatchObject({ hidden: true, removed: true });
  }
});

test("a site's SSL/TLS page asks only for what its viewer is shown", async () => {
  const replies = { "/addons/x/api/site": status, "/addons/x/api/site/detail": detail };
  const cached = `/addons/x/api/site/detail?cached=1&domain=${DOMAIN}`;
  const passive = `/addons/x/api/site?domain=${DOMAIN}`;

  const admin = await page([NAMESERVERS], replies, { admin: true });
  expect(admin.fetched).toEqual([cached]);
  expect(admin.box.childNodes).toHaveLength(1);
  const reader = await page([NAMESERVERS], { ...replies, ...access({ dns: "read" }) });
  expect(reader.fetched).toEqual([mine, cached]);
  const off = await page([NAMESERVERS], { ...replies, ...access({ dns: "off" }) });
  expect(off.fetched).toEqual([mine, passive]);
  expect(off.box.childNodes).toHaveLength(1);

  // Without the card's answer, or any answer about access, the nameservers still show.
  const failed = await page([NAMESERVERS], { "/addons/x/api/site": status }, { admin: true });
  expect(failed.fetched).toEqual([cached, passive]);
  expect(failed.box.childNodes).toHaveLength(1);
  expect((await page([NAMESERVERS], replies)).fetched).toEqual([mine, passive]);
});
