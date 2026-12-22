// lib/delegated-addons.ts against the catalog, the verbs and the injected tabs:
// what a typed table cannot hold on its own.
import { expect, test } from "bun:test";
import { ADDONS } from "../addons/catalog";
import { defaultAccessPolicy, parseAccessPolicy, roleMayDelegateAddon } from "../lib/delegated-access";
import { DELEGATABLE_ADDONS, DELEGATED_ADDONS, SITE_TAB_ADDONS } from "../lib/delegated-addons";
import { ADDON_VERBS, isDelegatedAccess, type WebAccess } from "../lib/gateway-protocol";
import { ANCHORS, TEMPLATES } from "../lib/panel-anchors";
import { ADDON_SITE_TABS, siteTabs } from "../lib/site-context";

test("the delegatable addons are the ones with delegated verbs, and all are in the catalog", () => {
  const withDelegatedVerbs = Object.entries(ADDON_VERBS)
    .filter(([, verbs]) => Object.values(verbs as Record<string, { web: WebAccess | false }>)
      .some(({ web }) => web !== false && isDelegatedAccess(web)))
    .map(([name]) => name);
  expect(withDelegatedVerbs.sort()).toEqual([...DELEGATABLE_ADDONS].sort());
  for (const addon of DELEGATABLE_ADDONS) expect(Object.keys(ADDONS)).toContain(addon);
});

test("every registered site tab is injected with its label and conditions, and no other addon injects one", () => {
  const injecting = Object.values(ADDONS)
    .filter((addon) => addon.targets.some((target) =>
      target.template === TEMPLATES.siteTabs && target.anchorAfter === ANCHORS.siteLogsTab))
    .map((addon) => addon.name);
  expect(injecting.sort()).toEqual([...SITE_TAB_ADDONS]);

  for (const { slug, label, url } of ADDON_SITE_TABS) {
    const { siteManagerOnly, siteTab } = DELEGATED_ADDONS[slug];
    const twig = ADDONS[slug]!.targets.find((target) => target.slug === "site-tab")!.snippet(url);
    expect(twig).toContain(`<li{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-tab="${slug}" hidden{% endif %}>`);
    expect(twig).toContain(`>${label}</a>`);
    expect(twig.includes("ROLE_SITE_MANAGER")).toBe(siteManagerOnly === true);
    expect(twig.match(/site\.type in \[(.*?)\]/)?.[1]?.replaceAll("'", "").split(", ")).toEqual(siteTab!.siteTypes as string[] | undefined);
    expect(twig.match(/{% if /g)!.length).toBe(twig.match(/{% endif %}/g)!.length);
  }
  expect(siteTabs({ domain: "a.test", user: "a", type: "nodejs" }).map((tab) => tab.slug)).not.toContain("stager");
});

test("siteManagerOnly in the table is what refuses a CloudPanel User's grant", () => {
  const base = defaultAccessPolicy();
  for (const addon of DELEGATABLE_ADDONS) {
    const allowed = !DELEGATED_ADDONS[addon].siteManagerOnly;
    expect(roleMayDelegateAddon("ROLE_USER", addon)).toBe(allowed);
    const grant = () => parseAccessPolicy({
      ...base, roles: { ...base.roles, ROLE_USER: { ...base.roles.ROLE_USER, [addon]: "read" } },
    });
    if (allowed) expect(grant().roles.ROLE_USER[addon]).toBe("read");
    else expect(grant).toThrow(/cannot be granted to CloudPanel Users/);
  }
});
