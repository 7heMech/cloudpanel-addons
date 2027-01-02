import { expect, test } from "bun:test";
import { NATIVE_SSL_TYPES, SCRIPT as script, sslFormSnippet, sslSitesSnippet, sslTargets, sslWordPressSnippet } from "../addons/panel-tweaks/inject/ssl";

const ORIGIN = "https://panel.example:8443";
const DOMAIN = "blog.example.com";
const CERTIFICATES = `/site/${DOMAIN}/certificates`;
const ISSUE = `/site/${DOMAIN}/certificates/lets-encrypt/new`;

/**
 * Enough of `document.cookie` to see what the script stores and when it expires.
 * The script catches whatever its callbacks throw, so a fake records what it
 * objects to in `violations` instead of failing an expect inside the script.
 */
function cookieJar(violations: string[], initial = "") {
  let value = initial;
  return {
    get: () => (value ? `__Host-clp_addons_ssl=${value}` : ""),
    set: (raw: string) => {
      if (!/^__Host-clp_addons_ssl=[^;]*; Path=\/; Secure; SameSite=Strict; Max-Age=\d+$/.test(raw)) violations.push(`cookie attributes: ${raw}`);
      value = /Max-Age=0$/.test(raw) ? "" : raw.split(";")[0]!.split("=")[1]!;
    },
    domains: () => (value ? decodeURIComponent(value).split(" ") : []),
  };
}

interface Reply { url?: string; token?: boolean; error?: string }

interface Element { tag: string; textContent: string; children: Element[] }

function element(tag: string) {
  return {
    tag, href: "", textContent: "", innerHTML: "", children: [] as Element[],
    appendChild(child: Element) { this.children.push(child); },
    insertBefore(child: Element) { this.children.unshift(child); },
    setAttribute() {},
    addEventListener() {},
  };
}

/** What the DNS addon's routes answer; absent means the addon is not installed. */
interface Dns { provision?: unknown; sessionStatus?: number }

function run(options: { cookie?: string; domainInput?: string; box?: boolean; boxDomain?: string; replies?: Reply[]; dns?: Dns }) {
  const violations: string[] = [];
  const jar = cookieJar(violations, options.cookie ? encodeURIComponent(options.cookie) : "");
  let submit = () => {};
  const form = {
    querySelector: () => ({ value: options.domainInput ?? "" }),
    addEventListener: (_: string, handler: () => void) => { submit = handler; },
  };
  const choice = { checked: true, form };
  /** What the alert reads, a copy button as its nameserver in brackets. */
  const alert = { className: "alert alert-info", textContent: "", links: [] as string[], parts: [] as string[],
    append(_: string, a: { href: string }) { this.links.push(a.href); },
    appendChild(child: Element) { this.parts.push(child.tag === "button" ? `[${child.children[0]!.textContent}]` : child.textContent); } };
  const box = {
    querySelector: () => alert,
    getAttribute: (name: string) => ({ "data-clp-auto-ssl": options.boxDomain ?? DOMAIN, "data-certificates-url": CERTIFICATES, "data-issue-url": ISSUE })[name],
  };
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const dnsCalls: Array<{ url: string; init?: RequestInit }> = [];
  const events: unknown[] = [];
  const replies = options.replies ?? [{ token: true }, { url: CERTIFICATES }];
  const document = {
    get cookie() { return `${jar.get()}; clp_addons_csrf=csrf-pair`; },
    set cookie(raw: string) { jar.set(raw); },
    getElementById: (id: string) => (id === "clp-auto-ssl" && options.domainInput !== undefined ? choice : null),
    querySelectorAll: () => (options.box ? [box] : []),
    createElement: (tag: string) => element(tag),
    createTextNode: (text: string) => ({ ...element("#text"), textContent: text }),
    head: element("head"),
  };
  const fetch = async (url: string, init: RequestInit) => {
    // The completion forgets its domain before it asks anything.
    if (jar.domains().includes(DOMAIN)) violations.push(`${url} was fetched while ${DOMAIN} was still pending`);
    if (url.startsWith("/addons/dns/")) {
      dnsCalls.push({ url, init });
      const session = url.endsWith("/session");
      const status = !options.dns ? 404 : session ? options.dns.sessionStatus ?? 200 : 200;
      const body = status !== 200 ? { ok: false } : session ? { ok: true } : options.dns!.provision;
      return { ok: status === 200, status, json: async () => body };
    }
    calls.push({ url, init });
    const reply = replies[calls.length - 1]!;
    return { url: `${ORIGIN}${reply.url ?? ISSUE}`, text: async () => JSON.stringify(reply) };
  };
  class DOMParser {
    parseFromString(raw: string) {
      const reply = JSON.parse(raw) as Reply;
      return {
        querySelector: (selector: string) => selector.includes("_token")
          ? (reply.token ? { form: "native form" } : null)
          : (reply.error ? { textContent: ` ${reply.error} ` } : null),
      };
    }
  }
  class NativeForm extends FormData {
    constructor(form: unknown) {
      super();
      if (form !== "native form") violations.push("FormData was not built from CloudPanel's form");
      this.append("site_lets_encrypt_certificate[_token]", "csrf");
      this.append("domains[]", DOMAIN);
      this.append("domains[]", `www.${DOMAIN}`);
      this.append("domains[]", "");
    }
  }
  new Function("document", "location", "fetch", "DOMParser", "FormData", "window", "CustomEvent", script)(
    document, { href: `${ORIGIN}/` }, fetch, DOMParser, NativeForm,
    { dispatchEvent: (event: unknown) => events.push(event) },
    class { constructor(_: string, public init: { detail: string }) {} },
  );
  const settled = async () => {
    await new Promise((r) => setTimeout(r, 20));
    expect(violations).toEqual([]);
  };
  return { jar, choice, alert, calls, dnsCalls, events, violations, submit: () => submit(), settled };
}

test("the option is withdrawn with its switch and is not a field of CloudPanel's form", () => {
  for (const snippet of [sslFormSnippet, sslSitesSnippet, sslWordPressSnippet]) expect(snippet(false)).toBe("");
  const checkbox = sslFormSnippet(true).match(/<input[^>]*>/)![0];
  expect(checkbox).toContain("checked");
  expect(checkbox).not.toMatch(/\bname=/);
  const targets = sslTargets(() => true);
  expect(targets.every((target) => !target.required)).toBe(true);
  for (const type of NATIVE_SSL_TYPES) {
    expect(targets.find((target) => target.template === `Frontend/Site/New/${type}.html.twig`)!.snippet("")).toContain('id="clp-auto-ssl"');
  }
  expect(() => new Function(script)).not.toThrow();
});

test("Sites only completes a pending site that still has the self-signed placeholder", () => {
  const twig = sslSitesSnippet(true);
  expect(twig).toContain("app.request.cookies.get('__Host-clp_addons_ssl')");
  expect(twig).toContain("site.domainName|lower in clpSslPending");
  expect(twig).toContain("constant('App\\\\Entity\\\\Certificate::TYPE_SELF_SIGNED')");
  // The script only comes with a status line.
  expect(twig.indexOf("<script>")).toBeGreaterThan(twig.indexOf("{% if loop.last %}"));
  expect(twig.indexOf("<script>")).toBeLessThan(twig.indexOf("{% endfor %}"));
  expect(sslWordPressSnippet(true)).toContain("clpSslDomain in clpSslPending");
});

test("a checked submit remembers the domain, an unchecked one or a rejected creation forgets it", () => {
  const form = run({ domainInput: " Blog.Example.com ", cookie: "other.example.com" });
  form.submit();
  expect(form.jar.domains()).toEqual(["other.example.com", DOMAIN]);
  form.choice.checked = false;
  form.submit();
  expect(form.jar.domains()).toEqual(["other.example.com"]);
  const rejected = run({ domainInput: DOMAIN, cookie: DOMAIN });
  expect(rejected.jar.domains()).toEqual([]);
  expect([...form.violations, ...rejected.violations]).toEqual([]);
});

test("without DNS, completion posts CloudPanel's own form for the created domain alone", async () => {
  // A site CloudPanel stored in mixed case is still forgotten.
  const done = run({ box: true, boxDomain: "Blog.Example.com", cookie: DOMAIN });
  await done.settled();
  expect(done.calls.map((call) => call.url)).toEqual([`${ORIGIN}${ISSUE}`, `${ORIGIN}${ISSUE}`]);
  const body = done.calls[1]!.init.body as FormData;
  expect(done.calls[1]!.init.method).toBe("POST");
  expect(body.getAll("domains[]")).toEqual(["Blog.Example.com"]);
  expect(body.get("site_lets_encrypt_certificate[_token]")).toBe("csrf");
  expect(done.alert.className).toBe("alert alert-success");
  expect(done.jar.domains()).toEqual([]);
  expect(done.events).toEqual([expect.objectContaining({ init: { detail: "Blog.Example.com" } })]);
});

test("anything but CloudPanel's redirect to the certificate list is a failure", async () => {
  const cases: Reply[][] = [[{}], [{ token: true }, { error: "DNS points elsewhere" }], [{ token: true }, { url: "/login" }]];
  for (const replies of cases) {
    const failed = run({ box: true, replies });
    await failed.settled();
    expect(failed.alert.className).toBe("alert alert-danger");
    expect(failed.alert.textContent).toContain("was not installed");
    expect(failed.alert.links).toEqual([`${ORIGIN}${CERTIFICATES}`]);
    expect(failed.events).toEqual([]);
    if (replies[1]?.error) expect(failed.alert.textContent).toContain("DNS points elsewhere");
  }
});

test("with DNS installed, its records are written first and name the certificate's domains", async () => {
  const done = run({ box: true, dns: { provision: { ok: true, data: { managed: true, ready: true, reason: "DNS is in place", certificateNames: [DOMAIN, `www.${DOMAIN}`] } } } });
  await done.settled();
  expect(done.dnsCalls.map((call) => call.url)).toEqual(["/addons/dns/api/session", "/addons/dns/api/provision"]);
  const provision = done.dnsCalls[1]!.init!;
  expect(JSON.parse(String(provision.body))).toEqual({ domain: DOMAIN, ssl: true });
  expect((provision.headers as Record<string, string>)["X-CLP-Addons-CSRF"]).toBe("csrf-pair");
  expect((done.calls[1]!.init.body as FormData).getAll("domains[]")).toEqual([DOMAIN, `www.${DOMAIN}`]);
  expect(done.alert.className).toBe("alert alert-success");
});

test("where DNS gets the certificate itself, CloudPanel is never asked for one, not even when that fails", async () => {
  const data = { managed: true, ready: true, reason: "DNS is in place", certificateNames: [DOMAIN], shared: true };
  for (const installed of [true, false]) {
    const page = run({ box: true, dns: { provision: { ok: true, data: { ...data, installed } } } });
    await page.settled();
    expect(page.calls).toEqual([]);
    expect(page.dnsCalls.map(({ url }) => url)).toEqual(["/addons/dns/api/session", "/addons/dns/api/provision", "/addons/dns/api/certificate"]);
    expect(page.alert.className).toBe(installed ? "alert alert-success" : "alert alert-warning");
  }
});

test("DNS that is not ready asks for no certificate and says why", async () => {
  const waiting = run({ box: true, dns: { provision: { ok: true, data: { managed: true, ready: false, reason: "Zone example.com is pending; set its nameservers", certificateNames: [] } } } });
  await waiting.settled();
  expect(waiting.calls).toEqual([]);
  expect(waiting.alert.className).toBe("alert alert-warning");
  expect(waiting.alert.textContent).toContain("Zone example.com is pending; set its nameservers.");
  expect(waiting.alert.textContent).toContain("requested automatically");
  // DNS requests it on its own, so there is nothing to do on the SSL/TLS tab.
  expect(waiting.alert.links).toEqual([]);
});

test("a zone waiting for its nameservers names them last, each a copy button", async () => {
  const nameServers = ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"];
  const waiting = run({ box: true, dns: { provision: { ok: true, data: { managed: true, ready: false, reason: "Zone example.com is pending", zone: "example.com", nameServers, certificateNames: [] } } } });
  await waiting.settled();
  expect(waiting.calls).toEqual([]);
  expect(waiting.alert.className).toBe("alert alert-warning");
  expect(waiting.alert.parts.join("")).toBe("example.com is waiting for its nameservers. The Let\u2019s Encrypt certificate is requested automatically "
    + "once Cloudflare sees them. At the domain\u2019s registrar, set its nameservers to [ada.ns.cloudflare.com] and [bob.ns.cloudflare.com].");
  expect(waiting.alert.links).toEqual([]);
});

test("a site DNS does not manage gets the created domain alone, and a DNS failure is reported", async () => {
  const unmanaged = run({ box: true, dns: { provision: { ok: true, data: { managed: false, ready: false, reason: "No DNS profile", certificateNames: [] } } } });
  await unmanaged.settled();
  expect((unmanaged.calls[1]!.init.body as FormData).getAll("domains[]")).toEqual([DOMAIN]);
  const failed = run({ box: true, cookie: DOMAIN, dns: { provision: { ok: false, error: "DNS is busy checking Cloudflare" } } });
  await failed.settled();
  expect(failed.calls).toEqual([]);
  expect(failed.alert.className).toBe("alert alert-danger");
  expect(failed.alert.textContent).toContain("DNS is busy checking Cloudflare. Refresh this page to try again.");
  // Nothing was requested, and DNS may not have recorded the request either, so a refresh starts over.
  expect(failed.jar.domains()).toEqual([DOMAIN]);
});

test("DNS refusing a non-administrator its session means it is not installed", async () => {
  const done = run({ box: true, dns: { sessionStatus: 403 } });
  await done.settled();
  expect(done.dnsCalls.map((call) => call.url)).toEqual(["/addons/dns/api/session"]);
  expect((done.calls[1]!.init.body as FormData).getAll("domains[]")).toEqual([DOMAIN]);
  expect(done.alert.className).toBe("alert alert-success");
});

test("DNS that does not answer asks for no certificate, and a refresh tries again", async () => {
  const failed = run({ box: true, cookie: DOMAIN, dns: { sessionStatus: 502 } });
  await failed.settled();
  expect(failed.calls).toEqual([]);
  expect(failed.alert.className).toBe("alert alert-danger");
  expect(failed.alert.textContent).toContain("Refresh this page to try again.");
  expect(failed.jar.domains()).toEqual([DOMAIN]);
});

test("a newly created PowerDNS zone pauses certificate issuance and shows copyable nameservers", async () => {
  const nameServers = ["ns1.example.net", "ns2.example.net"];
  // Pauses both when ready is false and when a provider reports active with zoneCreated: true.
  for (const ready of [false, true]) {
    const paused = run({
      box: true,
      dns: {
        provision: {
          ok: true,
          data: {
            managed: true,
            ready,
            zoneCreated: true,
            provider: "powerdns",
            zone: "example.com",
            nameServers,
            reason: "Zone example.com was just created",
            certificateNames: ready ? [DOMAIN] : [],
          },
        },
      },
    });
    await paused.settled();
    expect(paused.calls).toEqual([]);
    expect(paused.alert.className).toBe("alert alert-warning");
    expect(paused.alert.parts.join("")).toBe(
      "example.com is waiting for its nameservers. The Let\u2019s Encrypt certificate is requested automatically "
      + "once delegation propagates. At the domain\u2019s registrar, set its nameservers to [ns1.example.net] and [ns2.example.net].",
    );
    expect(paused.alert.parts.join("")).not.toContain("Cloudflare");
    expect(paused.alert.links).toEqual([]);
  }
});

test("a newly created zone with no nameservers still pauses issuance with delegation guidance", async () => {
  const paused = run({
    box: true,
    dns: {
      provision: {
        ok: true,
        data: {
          managed: true,
          ready: false,
          zoneCreated: true,
          provider: "powerdns",
          zone: "example.com",
          reason: "Zone example.com was just created",
          certificateNames: [],
        },
      },
    },
  });
  await paused.settled();
  expect(paused.calls).toEqual([]);
  expect(paused.alert.className).toBe("alert alert-warning");
  expect(paused.alert.textContent).toContain("new PowerDNS zone example.com was created");
  expect(paused.alert.textContent).toContain("delegation propagates");
  expect(paused.alert.links).toEqual([]);
});

test("a newly created Cloudflare zone pauses issuance and keeps Cloudflare nameserver wording", async () => {
  const nameServers = ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"];
  const paused = run({
    box: true,
    dns: {
      provision: {
        ok: true,
        data: {
          managed: true,
          ready: false,
          zoneCreated: true,
          provider: "cloudflare",
          zone: "example.com",
          nameServers,
          reason: "Zone example.com is pending",
          certificateNames: [],
        },
      },
    },
  });
  await paused.settled();
  expect(paused.calls).toEqual([]);
  expect(paused.alert.className).toBe("alert alert-warning");
  expect(paused.alert.parts.join("")).toContain("once Cloudflare sees them");
  expect(paused.alert.parts.join("")).toContain("[ada.ns.cloudflare.com] and [bob.ns.cloudflare.com]");
});
