import { expect, test } from "bun:test";
import type { AddonLayout } from "../lib/app-ui";
import { jsonResponse, type RequestAuth } from "../lib/app-http";
import { createSiteAddonApp } from "../lib/site-pages";

const layout: AddonLayout = (title, content, { admin, site }) =>
  JSON.stringify({ title, content, admin, site: site ? { domain: site.domain, addonSlugs: site.addonSlugs } : null });

const handle = createSiteAddonApp({
  pages: {
    addon: "git",
    title: "Git Deploy",
    layout,
    fragment: (title, html) => ({ ok: true, title, css: "", html, script: "" }),
    headers: { "X-Test": "kept" },
    overview: () => "every site",
    site: async (domain, { canWrite }) => {
      if (domain === "other.example.com") throw new Error("access denied: other.example.com is not one of yours");
      if (domain === "gone.example.com") throw new Error("CloudPanel site not found: gone.example.com");
      return { title: `Git: ${domain}`, content: `write ${canWrite}`, context: { domain, user: "shop", type: "php" } };
    },
  },
  get: { "/api/session": () => jsonResponse({ ok: true }) },
});

const admin: RequestAuth = { user: "admin", roles: ["ROLE_ADMIN"] };
const reader: RequestAuth = { user: "bob", roles: ["ROLE_USER"], accessLevel: "read" };
const get = (path: string, auth: RequestAuth | null) => {
  const url = new URL(path, "https://panel.test");
  return handle(new Request(url.href), url.pathname, null, null, auth);
};

test("the overview is the administrator's alone", async () => {
  const page = await get("/", admin);
  expect(page.status).toBe(200);
  expect(page.headers.get("X-Test")).toBe("kept");
  expect(await page.json()).toEqual({ title: "Git Deploy", content: "every site", admin: true, site: null });
  for (const auth of [reader, null]) {
    const refused = await get("/", auth);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ ok: false, error: "administrator role required" });
  }
});

test("a site opens inside CloudPanel, or on its own with the site header", async () => {
  const embedded = await get("/?domain=shop.example.com", reader);
  expect(embedded.status).toBe(302);
  expect(embedded.headers.get("Location")).toBe("/site/shop.example.com/settings?clp-addon=git");

  const page = await (await get("/?domain=shop.example.com&embed=0", reader)).json() as Record<string, any>;
  expect(page.content).toBe("write false");
  expect(page.admin).toBe(false);
  expect(page.site.domain).toBe("shop.example.com");
  expect(page.site.addonSlugs).toBeArray();
});

test("the fragment and the page answer a refused, missing or invalid site alike", async () => {
  const fragment = await get("/fragment?domain=shop.example.com", admin);
  expect(await fragment.json()).toMatchObject({ ok: true, title: "Git: shop.example.com", html: "write true" });
  for (const [domain, status] of [["other.example.com", 403], ["gone.example.com", 404], ["not_a_host", 400]] as const) {
    expect((await get(`/fragment?domain=${domain}`, reader)).status).toBe(status);
    expect((await get(`/?domain=${domain}&embed=0`, reader)).status).toBe(status);
  }
});

test("other routes fall through to the app", async () => {
  expect((await get("/api/session", reader)).status).toBe(200);
  expect((await get("/api/none", reader)).status).toBe(404);
});
