// The site-user and database-name schemes are shared by the manager and both
// privileged actions. Keeping these on the exported helpers prevents the
// callers from silently drifting apart.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionFailure, DELEGATED_FLAG_NAMES, parseActionFlags, parseDelegatedFlags } from "../lib/action";
import { runStagerAction } from "../addons/stager/action";
import { readFlatJsonField } from "../lib/files";
import { readPanelSiteDomains, tableColumns } from "../lib/panel-db";
import {
  availableSiteUser, dbNameFor, dbUserFor, panelSiteUserFor, siteUserFor, siteUserTaken,
} from "../lib/site-user";

const DOMAINS = [
  "demo.clp-stg.local",
  "addons.clp-stg.local",
  // Same first ten characters once punctuation is stripped. Under the schemes
  // this replaces, these two produced identical account names.
  "demo.clp-stg.dev",
  "demo.clp-stg.example.com",
  "a.io",
  "UPPER.Example.COM",
];

for (const domain of DOMAINS) {
  test(`${domain} yields a valid Linux account name`, () => {
    expect(siteUserFor(domain)).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
  });
}

test("no two distinct domains share a site-user name", () => {
  const seen = new Map<string, string>();
  for (const domain of DOMAINS) {
    const name = siteUserFor(domain);
    const clash = seen.get(name);
    expect(clash === undefined || clash === domain, `${domain} collides with ${clash} as ${name}`).toBe(true);
    seen.set(name, domain);
  }
});

// The staging database and its user are named from the target domain too, and
// they land in MySQL rather than /etc/passwd: 64 characters for a schema, 32
// for a user, and no dots or hyphens, which a domain has plenty of.
for (const domain of DOMAINS) {
  test(`${domain} yields legal MySQL schema and user names`, () => {
    expect(dbNameFor(domain)).toMatch(/^[a-z][a-z0-9]{0,63}$/);
    expect(dbUserFor(domain)).toMatch(/^[a-z][a-z0-9]{0,31}$/);
  });
}

test("no two distinct domains share a database name", () => {
  const seen = new Map<string, string>();
  for (const domain of DOMAINS) {
    const name = dbNameFor(domain);
    const clash = seen.get(name);
    expect(clash === undefined || clash === domain.toLowerCase(), `${domain} collides with ${clash} as ${name}`).toBe(true);
    seen.set(name, domain.toLowerCase());
  }
});

// The site user an Instatic instance gets is the one CloudPanel's own New Site
// page would have suggested, because an operator reads it in the panel's site
// list beside sites the panel named itself.
describe("the panel-style site user", () => {
  // Measured, not guessed: these are the names CloudPanel wrote for these two
  // sites on this project's staging box.
  for (const [domain, panelWrote] of [
    ["the.staging.renaissancechurch.com", "renaissancechurch-the-staging"],
    ["there.staging.renaissancechurch.com", "renaissancechurch-there-staging"],
  ] as const) {
    test(`matches what the panel wrote for ${domain}`, () => {
      expect(panelSiteUserFor(domain)).toBe(panelWrote);
    });
  }

  test("an apex domain is just its registrable label", () => {
    expect(panelSiteUserFor("sus.com")).toBe("sus");
    expect(panelSiteUserFor("testing.com")).toBe("testing");
  });

  test("a subdomain follows the registrable label, in the order it is written", () => {
    expect(panelSiteUserFor("demo.example.com")).toBe("example-demo");
    expect(panelSiteUserFor("bdn.wpsite.example.test")).toBe("example-bdn-wpsite");
    expect(panelSiteUserFor("bdn.wpsite.example.local")).toBe("example-bdn-wpsite");
  });

  test("hyphens in domain labels are preserved without colliding with unhyphenated names", () => {
    expect(panelSiteUserFor("example-blog.com")).toBe("example-blog");
    expect(panelSiteUserFor("shop-front.example-blog.com")).toBe("example-blog-shop-front");
    expect(availableSiteUser("example-blog.com", (user) => user === "exampleblog")).toBe("example-blog");
  });

  // The panel reads the registrable domain off the public suffix list, so the
  // label before a country code can belong to the suffix rather than the site.
  test("a multi-part public suffix is not mistaken for the registrable label", () => {
    expect(panelSiteUserFor("example.co.uk")).toBe("example");
    expect(panelSiteUserFor("shop.example.com.au")).toBe("example-shop");
    expect(panelSiteUserFor("example.co")).toBe("example");
    expect(panelSiteUserFor("co.example.com")).toBe("example-co");
  });

  for (const [domain, expected] of [
    ["blog.example.uk.com", "example-blog"],
    ["blog.example.k12.ca.us", "example-blog"],
    ["blog.example.github.io", "example-blog"],
    ["blog.foo.ck", "blog"],
    ["blog.www.ck", "www-blog"],
    ["www.city.kawasaki.jp", "city"],
  ] as const) {
    test(`${domain} resolves private suffixes, wildcard rules and exceptions`, () => {
      expect(panelSiteUserFor(domain)).toBe(expected);
    });
  }

  // The panel's own suggestion skips a bare www.
  test("a bare www is not named", () => {
    expect(panelSiteUserFor("www.example.com")).toBe("example");
    expect(panelSiteUserFor("www.example.co.uk")).toBe("example");
    expect(panelSiteUserFor("www.demo.example.com")).toBe("example-www-demo");
  });

  test("case and punctuation are normalised away", () => {
    expect(panelSiteUserFor("UPPER.Example.COM")).toBe("example-upper");
    expect(panelSiteUserFor("example.com.")).toBe("example");
  });

  // useradd wants a name that starts with a letter and fits in 32 characters,
  // and a domain owes neither.
  for (const domain of [
    "1st.example.com",
    "a.io",
    "a-very-long-subdomain.another-long-part.averylongregistrabledomain.com",
  ]) {
    test(`${domain} still yields a usable account name`, () => {
      expect(panelSiteUserFor(domain)).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
    });
  }
});

// CloudPanel refuses a second site on one site user -- "siteUser: This value
// already exists" -- and two domains that differ only in their TLD ask for the
// same name, so the create path has to be handed one that is free.
describe("picking a free site user", () => {
  test("uses the panel-style name when nothing holds it", () => {
    expect(availableSiteUser("example.com", () => false)).toBe("example");
  });

  test("numbers the next one when the name is taken", () => {
    expect(availableSiteUser("example.com", (user) => user === "example")).toBe("example-2");
    expect(availableSiteUser("example.com", (user) => ["example", "example-2"].includes(user)))
      .toBe("example-3");
  });

  test("a numbered name still fits an account name", () => {
    const long = "a-very-long-subdomain.another-long-part.averylongregistrabledomain.com";
    const taken = new Set([panelSiteUserFor(long)]);
    const picked = availableSiteUser(long, (user) => taken.has(user));
    expect(picked).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
    expect(taken.has(picked)).toBe(false);
  });

  test("it gives up rather than looping when everything is taken", () => {
    expect(() => availableSiteUser("example.com", () => true)).toThrow(/could not find a free site user/);
  });
});

// Two different things refuse a site user, and they do not hold the same set:
// createUser fails when the account exists, and CloudPanel validates the site
// row separately. Asking only getent would offer a name a site already holds,
// which the panel then rejects with "siteUser: This value already exists".
test("a site user is taken when an account or a panel site already has it", () => {
  const root = mkdtempSync(join(tmpdir(), "site-user-"));
  try {
    const panelDb = join(root, "panel.db");
    const db = new Database(panelDb);
    db.run("CREATE TABLE site (user TEXT)");
    db.run("INSERT INTO site VALUES ('site-only-user')");
    db.close();
    expect(siteUserTaken("root", panelDb)).toBe(true);
    expect(siteUserTaken("site-only-user", panelDb)).toBe(true);
    expect(siteUserTaken("nobody-has-this-user", panelDb)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("parseActionFlags", () => {
  const spec = {
    values: ["--email", "--panel-user", ...DELEGATED_FLAG_NAMES] as const,
    booleans: ["--async"] as const,
  };

  test("refuses a space-separated value flag from swallowing --as-user=bob (with or without --access-level)", async () => {
    for (const args of [
      ["--email", "--as-user=bob", "--access-level=write"],
      ["--email", "--as-user=bob"],
    ]) {
      expect(() => parseActionFlags(args, spec)).toThrow(ActionFailure);
      expect(() => parseActionFlags(args, spec)).toThrow(/--email needs a value/);
    }
    // End-to-end through stager's action parser: fails closed and never runs as admin.
    const stderr = process.stderr.write;
    const logged: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => { logged.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      for (const argv of [
        ["sites", "--email", "--as-user=bob", "--access-level=write"],
        ["sites", "--email", "--as-user=bob"],
      ]) {
        expect(await runStagerAction(argv, { rootUid: 0, paths: { emitReply: false } })).toBe(1);
      }
    } finally {
      process.stderr.write = stderr;
    }
    expect(logged.join("")).toContain("--email needs a value");
  });

  test("accepts delegated identity flags only in --flag=value form", () => {
    for (const args of [
      ["--as-user", "bob"],
      ["--access-level", "write"],
      ["--panel-user", "bob"],
    ]) {
      expect(() => parseActionFlags(args, spec)).toThrow(ActionFailure);
      expect(() => parseActionFlags(args, spec)).toThrow(/must use --.*=<value> form/);
    }
    const parsed = parseActionFlags(["--email", "ops@example.test", "--as-user=bob", "--access-level=write", "--async"], spec);
    expect(parsed.values["--email"]).toBe("ops@example.test");
    expect(parsed.booleans["--async"]).toBe(true);
    expect(parseDelegatedFlags(parsed.values)).toEqual({ asUser: "bob", accessLevel: "write", previewUser: "" });
    // Type-level check: unknown flag names must fail type-checking.
    // @ts-expect-error misspelled value flag name
    void parsed.values["--emial"];
    // @ts-expect-error misspelled boolean flag name
    void parsed.booleans["--asyn"];
  });
});

describe("readFlatJsonField", () => {
  test("returns top-level primitive fields as strings and ignores objects, arrays, null, and broken JSON", () => {
    const root = mkdtempSync(join(tmpdir(), "flat-json-"));
    try {
      const valid = join(root, "meta.json");
      writeFileSync(valid, JSON.stringify({
        domain: "site.example.test",
        port: 39010,
        siteCreatedByAddon: true,
        nested: { a: 1 },
        list: ["x"],
        empty: null,
      }));
      expect(readFlatJsonField(valid, "domain")).toBe("site.example.test");
      expect(readFlatJsonField(valid, "port")).toBe("39010");
      expect(readFlatJsonField(valid, "siteCreatedByAddon")).toBe("true");
      expect(readFlatJsonField(valid, "nested")).toBe("");
      expect(readFlatJsonField(valid, "list")).toBe("");
      expect(readFlatJsonField(valid, "empty")).toBe("");
      expect(readFlatJsonField(valid, "missing")).toBe("");

      const broken = join(root, "broken.json");
      writeFileSync(broken, '{"domain": "partial.example.test"');
      expect(readFlatJsonField(broken, "domain")).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tableColumns", () => {
  test("reads valid SQLite table columns and rejects invalid SQL identifiers", () => {
    const db = new Database(":memory:");
    try {
      db.run("CREATE TABLE site (id INTEGER, domain_name TEXT)");
      expect([...tableColumns(db, "site")]).toEqual(["id", "domain_name"]);
      for (const bad of ["site; DROP TABLE site; --", "1bad", "site-name", ""]) {
        expect(() => tableColumns(db, bad)).toThrow(/invalid SQLite table name/);
      }
    } finally {
      db.close();
    }
  });
});

test("a panel database that cannot be queried is unreadable, not a panel with no sites", () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-sites-"));
  try {
    const file = join(dir, "db.sq3");
    expect(readPanelSiteDomains(file)).toEqual({ readable: false, domains: new Set() });
    writeFileSync(file, "not a database, and long enough for SQLite to look at its header".repeat(20));
    expect(readPanelSiteDomains(file)).toEqual({ readable: false, domains: new Set() });
    rmSync(file);
    const db = new Database(file);
    db.run("CREATE TABLE other (id INTEGER)");
    expect(readPanelSiteDomains(file).readable).toBe(false);
    db.run("CREATE TABLE site (domain_name TEXT)");
    db.run("INSERT INTO site VALUES ('www.example.com')");
    db.close();
    expect(readPanelSiteDomains(file)).toEqual({ readable: true, domains: new Set(["www.example.com"]) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
