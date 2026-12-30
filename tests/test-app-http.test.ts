import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BodyError, MAX_BODY_BYTES, SECURITY_HEADERS, acceptsGzip, addonPageResponse, authContext, bodyErrorResponse,
  clientIp, contentSecurityPolicy, esc, escJs, guardMutation, htmlResponse, jsonResponse, newCsrfToken, policyHeaders,
  policyResponse, readJsonObject, redirectResponse, safeDecodePathSegment, staticAssetResponse, validateDomain,
  validateExactDomain,
} from "../lib/app-http";
import { CLOUDFLARE_PLAN_JS } from "../lib/cloudflare/connect-dialog";
import { appRequest } from "./app-request";
import { handle as instaticHandle } from "../addons/instatic/app/index";
import { instaticService } from "../addons/instatic/app/service";
import * as tags from "../addons/instatic/app/tags";
import { handle as stagerHandle } from "../addons/stager/app/index";
import { stagerService } from "../addons/stager/app/service";

describe("response policy", () => {
  test("every response carries the content type, no-store and the security headers", () => {
    for (const res of [htmlResponse("<p>hi</p>"), jsonResponse({ ok: true })]) {
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(res.headers.get(name)).toBe(value);
      }
    }
    expect(htmlResponse("").headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(jsonResponse({}).headers.get("Content-Type")).toBe("application/json");
  });

  test("a caller's own header wins over the default it replaces", async () => {
    const preview = `${SECURITY_HEADERS["Content-Security-Policy"]}; frame-src 'self' blob:`;
    const res = htmlResponse("", { headers: { "Content-Security-Policy": preview } });
    expect(res.headers.get("Content-Security-Policy")).toBe(preview);
    // The rest of the policy is still applied around the override.
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Cache-Control")).toBe("no-store");

    const asset = policyResponse("x", "text/javascript; charset=utf-8", {
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
    });
    expect(asset.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(await asset.text()).toBe("x");
  });

  test("a bare number is the status and nothing else", () => {
    const res = jsonResponse({ ok: false }, 404);
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Security-Policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]!);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(htmlResponse("", 500).status).toBe(500);
  });

  test("a page's own CSP replaces a directive in place and adds a new one last", () => {
    const base = SECURITY_HEADERS["Content-Security-Policy"]!;
    expect(contentSecurityPolicy()).toBe(base);
    expect(contentSecurityPolicy({ "form-action": "https://shop.example.com" }))
      .toBe(base.replace("form-action 'none'", "form-action https://shop.example.com"));
    expect(contentSecurityPolicy({ "frame-src": "'self' blob:" })).toBe(`${base}; frame-src 'self' blob:`);
  });

  test("caller headers are merged, not spread", () => {
    // Spreading is what the addons did. A Headers instance spreads to {} and an
    // array of pairs spreads to index keys, so either one silently lost the
    // caller's headers and kept only the defaults.
    const fromHeaders = jsonResponse({}, { headers: new Headers({ "X-Test": "one" }) });
    expect(fromHeaders.headers.get("X-Test")).toBe("one");
    const fromPairs = jsonResponse({}, { headers: [["X-Test", "two"]] });
    expect(fromPairs.headers.get("X-Test")).toBe("two");
  });

  test("the CSRF cookie is panel-wide, strict and secure", () => {
    const token = newCsrfToken();
    const cookies = htmlResponse("", { csrf: token }).headers.getSetCookie();
    expect(cookies.length).toBe(1);
    expect(cookies[0]).toContain(`clp_addons_csrf=${token}`);
    expect(cookies[0]).toContain("Path=/");
    expect(cookies[0]).toContain("SameSite=Strict");
    expect(cookies[0]).toContain("Secure");
    expect(htmlResponse("").headers.getSetCookie().length).toBe(0);
  });

  test("a redirect carries the policy and no content type", () => {
    const res = redirectResponse("/addons/maintenance/");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/addons/maintenance/");
    expect(res.headers.get("Content-Type")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  test("policyHeaders answers for a response this module does not build", () => {
    // The job stream builds its own response around a ReadableStream and needs
    // its own caching rules; what it must not do is skip the security headers.
    const headers = policyHeaders("text/event-stream", { "Cache-Control": "no-cache, no-transform" });
    expect(headers.get("Content-Type")).toBe("text/event-stream");
    expect(headers.get("Cache-Control")).toBe("no-cache, no-transform");
    expect(headers.get("Content-Security-Policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]!);
  });

  test("guardMutation's refusals go out under the same policy", async () => {
    const res = guardMutation(new Request("http://localhost/api/x", { method: "POST" }))!;
    expect(res.status).toBe(403);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: false, error: "missing Origin header" });
  });
});

describe("bounded JSON reads", () => {
  const post = (body: string | null, headers: Record<string, string> = {}): Request =>
    new Request("http://localhost/api/x", { method: "POST", body, headers });

  test("reads a JSON object", async () => {
    expect(await readJsonObject(post(JSON.stringify({ enabled: true })))).toEqual({ enabled: true });
  });

  test("refuses a declared length over the limit before reading a byte", async () => {
    const req = post(null, { "content-length": String(MAX_BODY_BYTES + 1) });
    const error = await readJsonObject(req, MAX_BODY_BYTES).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BodyError);
    expect((error as BodyError).status).toBe(413);
    expect((error as BodyError).message).toBe("request body is too large");
  });

  test("refuses an oversized chunked body while it is arriving", async () => {
    // No Content-Length to check, so the declared-length guard cannot help and
    // req.text() would buffer the whole thing before anyone could measure it.
    let pushed = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pushed++;
        controller.enqueue(new Uint8Array(256).fill(0x61));
        if (pushed > 200) controller.close();
      },
    });
    const req = new Request("http://localhost/api/x", {
      method: "POST",
      body: stream,
      duplex: "half",
    });
    const error = await readJsonObject(req, 1024).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BodyError);
    expect((error as BodyError).status).toBe(413);
    // Abandoned early rather than read to the end.
    expect(pushed).toBeLessThan(200);
  });

  test("refuses a malformed Content-Length", async () => {
    const error = await readJsonObject(post("{}", { "content-length": "not-a-number" }))
      .catch((err: unknown) => err);
    expect((error as BodyError).message).toBe("malformed Content-Length");
    expect((error as BodyError).status).toBe(400);
  });

  test("refuses invalid JSON and JSON that is not an object", async () => {
    for (const [body, message] of [
      ["{", "body must be valid JSON"],
      ["", "body must be valid JSON"],
      ["42", "body must be a JSON object"],
      ['"text"', "body must be a JSON object"],
      ["[1,2]", "body must be a JSON object"],
      ["null", "body must be a JSON object"],
    ] as const) {
      const error = await readJsonObject(post(body)).catch((err: unknown) => err);
      expect((error as BodyError).message).toBe(message);
      expect((error as BodyError).status).toBe(400);
    }
  });

  test("refuses a Content-Length that is not a run of digits", async () => {
    // Number() would read every one of these as a small enough number and let
    // the body through on a claim that is not a Content-Length at all.
    // No " 12 " here: Headers trims the value before anyone reads it, so that
    // one arrives as a perfectly ordinary "12".
    for (const declared of ["0x40", "1e3", "", "+12", "1.5", "-1"]) {
      const error = await readJsonObject(post(null, { "content-length": declared })).catch((err: unknown) => err);
      expect((error as BodyError).message).toBe("malformed Content-Length");
      expect((error as BodyError).status).toBe(400);
    }
  });

  test("bodyErrorResponse answers a BodyError and rethrows anything else", async () => {
    const res = bodyErrorResponse(new BodyError("request body is too large", 413));
    expect(res.status).toBe(413);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await res.json()).toEqual({ ok: false, error: "request body is too large" });
    // A server fault is not a bad request and must not be reported as one.
    expect(() => bodyErrorResponse(new TypeError("boom"))).toThrow("boom");
  });
});

describe("repeated Set-Cookie", () => {
  test("a caller's cookies survive the merge beside the CSRF cookie", () => {
    const headers = new Headers();
    headers.append("Set-Cookie", "a=1; Path=/");
    headers.append("Set-Cookie", "b=2; Path=/");
    headers.set("X-Thing", "kept");
    const res = jsonResponse({ ok: true }, { headers, csrf: "token" });
    const cookies = res.headers.getSetCookie();
    expect(cookies).toContain("a=1; Path=/");
    expect(cookies).toContain("b=2; Path=/");
    // The caller's two and the CSRF cookie, not one collapsed value.
    expect(cookies.length).toBe(3);
    expect(res.headers.get("X-Thing")).toBe("kept");
  });

  test("a redirect keeps them too and still carries the policy", () => {
    const headers: [string, string][] = [["Set-Cookie", "a=1"], ["Set-Cookie", "b=2"]];
    const res = redirectResponse("/addons/stager/", { headers });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/addons/stager/");
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Frame-Options")).toBe(SECURITY_HEADERS["X-Frame-Options"]!);
  });
});

describe("domain validation", () => {
  test("validateDomain rewrites to the canonical form; validateExactDomain only accepts it", () => {
    expect(validateDomain(" Shop.Example.com. ")).toBe("shop.example.com");
    expect(validateExactDomain(" Shop.Example.com. ")).toBeNull();
    expect(validateExactDomain("shop.example.com")).toBe("shop.example.com");
    for (const bad of [null, 42, "", "localhost", "a..b.com", `${"a".repeat(250)}.com`]) {
      expect(validateDomain(bad)).toBeNull();
      expect(validateExactDomain(bad)).toBeNull();
    }
  });
});

describe("path segment decoding", () => {
  test("decodes a segment and refuses malformed encoding", () => {
    expect(safeDecodePathSegment("a%20b")).toBe("a b");
    expect(safeDecodePathSegment("example.com")).toBe("example.com");
    // decodeURIComponent throws a URIError here, which a route calling it
    // directly turned into a 500 from the socket boundary.
    expect(safeDecodePathSegment("%")).toBeNull();
    expect(safeDecodePathSegment("%zz")).toBeNull();
  });
});

describe("HTML and JavaScript escaping", () => {
  test("esc encodes HTML rather than removing characters", () => {
    expect(esc(`<tag attr="quoted">&'`)).toBe("&lt;tag attr=&quot;quoted&quot;&gt;&amp;&#x27;");
    expect(esc("<&>")).toBe("&lt;&amp;&gt;");
  });

  // A root action's error text can carry anything a site or a job wrote.
  test("the addon error pages encode what the action said", async () => {
    const markup = "<img src=x onerror=alert(1)>";
    const spies = [
      spyOn(instaticService, "listInstancesOrThrow").mockRejectedValue(new Error(markup)),
      spyOn(instaticService, "listJobs").mockResolvedValue([]),
      spyOn(tags, "listAvailableTags").mockResolvedValue({ tags: [], latest: "", source: "releases" } as never),
      spyOn(stagerService, "snapshot").mockRejectedValue(new Error("no snapshot")),
      spyOn(stagerService, "listJobs").mockRejectedValue(new Error(markup)),
      spyOn(stagerService, "getJob").mockResolvedValue({ ok: false, error: markup } as never),
    ];
    try {
      const admin = { user: "admin", roles: ["ROLE_ADMIN"] };
      const pages = [
        await instaticHandle(appRequest("/"), "/", undefined, undefined, admin),
        await stagerHandle(appRequest("/"), "/", undefined, undefined, admin),
        await stagerHandle(appRequest("/jobs/20260910T120000Z-abcdef"), "/jobs/20260910T120000Z-abcdef", undefined, undefined, admin),
      ];
      for (const res of pages) {
        const html = await res.text();
        expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
        expect(html).not.toContain(markup);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  // escJs writes into a single-quoted JS string that itself sits inside a
  // double-quoted HTML attribute, so a character that is inert to JavaScript
  // can still end the attribute.
  test("escJs may not break out of the attribute it sits in", () => {
    expect(escJs('a"b')).not.toInclude('"');
    expect(escJs("a'b")).toBe("a\\'b");
    expect(escJs("</script>")).not.toInclude("<");
    expect(escJs("</script>")).not.toInclude(">");
    expect(escJs("&amp;")).not.toInclude("&");
    expect(escJs("a\nb")).toBe("a\\nb");
    expect(escJs("stg.example.com")).toBe("stg.example.com");
  });

  // The whole point: what comes out must still be the input to JavaScript.
  for (const value of ['a"b', "a'b", "</script>", "&amp;", "a\nb", "\u00b5\u2014\u00fc"]) {
    test(`${JSON.stringify(value)} still means itself to JavaScript`, () => {
      expect(new Function(`return '${escJs(value)}'`)()).toBe(value);
    });
  }
});

describe("CSRF and origin guard", () => {
  function mutation(headers: Record<string, string>, url = "https://panel.example:8443/addons/stager/api/clones"): Request {
    return new Request(url, { method: "POST", headers: { Cookie: "clp_addons_csrf=csrf_token", "x-clp-addons-csrf": "csrf_token", ...headers } });
  }

  function csrf(cookie: string, header: string): Request {
    return new Request("https://panel.example/addons/instatic/api/instances", {
      method: "POST",
      headers: { Origin: "https://panel.example", Host: "panel.example", Cookie: cookie, "x-clp-addons-csrf": header },
    });
  }

  test("duplicate cookie names keep the first value", () => {
    expect(guardMutation(csrf("clp_addons_csrf=first; clp_addons_csrf=second", "first"))).toBeNull();
    expect(guardMutation(csrf("clp_addons_csrf=first; clp_addons_csrf=second", "second"))?.status).toBe(403);
  });

  test("an empty CSRF cookie remains invalid", () => {
    expect(guardMutation(csrf("clp_addons_csrf=", "anything"))?.status).toBe(403);
  });

  test("equals signs and percent-encoding in a cookie value survive validation", () => {
    expect(guardMutation(csrf("clp_addons_csrf=left=middle=right", "left=middle=right"))).toBeNull();
    expect(guardMutation(csrf("clp_addons_csrf=left%2Fmiddle", "left/middle"))).toBeNull();
  });

  test("same-origin is accepted with an explicit port and when a proxy strips it", () => {
    expect(guardMutation(mutation({ Origin: "https://panel.example:8443", Host: "panel.example:8443" }))).toBeNull();
    expect(guardMutation(mutation({ Origin: "https://panel.example:8443", Host: "panel.example" }))).toBeNull();
  });

  // The panel is on 8443 and its tenants' own sites are on 443, so a mismatched
  // port is the shape a cross-site request from a hosted site actually takes.
  test("a different origin, port or scheme is refused", () => {
    for (const origin of [
      "https://evil.example:8443",
      "https://panel.example",
      "https://panel.example:3000",
      "http://panel.example:8443",
    ]) {
      expect(guardMutation(mutation({ Origin: origin, Host: "panel.example:8443" }))?.status).toBe(403);
    }
  });

  test("a spoofed X-Forwarded-Host cannot rescue a cross-origin request", () => {
    expect(guardMutation(mutation({
      Origin: "https://evil.example:8443",
      Host: "panel.example:8443",
      "X-Forwarded-Host": "evil.example:8443",
    }))?.status).toBe(403);
  });
});


describe("request IP addresses", () => {
  test("all supported forwarding headers normalize IPv4-mapped hosts", () => {
    for (const header of ["CF-Connecting-IP", "X-Real-IP", "X-Forwarded-For"]) {
      for (const value of ["::ffff:203.0.113.9", "::FFFF:CB00:7109", "0:0:0:0:0:ffff:203.0.113.9"]) {
        const forwarded = header === "X-Forwarded-For" ? `${value}, 198.51.100.1` : value;
        const req = new Request("https://panel.example.com/", { headers: { [header]: forwarded } });
        expect(clientIp(req)).toBe("203.0.113.9");
      }
    }
  });

  test("normalization preserves header precedence, ordinary addresses and invalid-IP refusals", () => {
    expect(clientIp(new Request("https://panel.example.com/", { headers: {
      "CF-Connecting-IP": "::ffff:203.0.113.9", "X-Real-IP": "198.51.100.1", "X-Forwarded-For": "198.51.100.2",
    } }))).toBe("203.0.113.9");
    for (const [value, expected] of [
      ["203.0.113.9", "203.0.113.9"], ["2001:DB8::1", "2001:DB8::1"],
      ["::203.0.113.9", "::203.0.113.9"], ["fe80::1%lo", "fe80::1%lo"],
      ["::ffff:256.0.113.9", ""], ["::ffff:203.0.113.009", ""], ["not-an-ip", ""], ["", ""],
    ]) {
      expect(clientIp(new Request("https://panel.example.com/", { headers: { "X-Real-IP": value! } }))).toBe(expected!);
    }
  });
});

describe("authContext and addonPageResponse", () => {
  test("authContext fails closed on null and distinguishes admin vs delegated users", () => {
    expect(authContext(null)).toEqual({ admin: false, canWrite: false, canRead: false, tabs: {} });
    expect(authContext({ user: "root", roles: ["ROLE_ADMIN"] })).toEqual({
      admin: true, canWrite: true, canRead: true, tabs: {},
    });
    const readOnly = authContext({ user: "alice", roles: ["ROLE_USER"], accessLevel: "read" });
    expect(readOnly.admin).toBe(false);
    expect(readOnly.canRead).toBe(true);
    expect(readOnly.canWrite).toBe(false);
    const writer = authContext({ user: "bob", roles: ["ROLE_SITE_MANAGER"], accessLevel: "write" });
    expect(writer.admin).toBe(false);
    expect(writer.canRead).toBe(true);
    expect(writer.canWrite).toBe(true);
  });

  test("addonPageResponse preserves custom headers on both 200 and 500 responses", async () => {
    const csp = contentSecurityPolicy({ "frame-src": "'self'" });
    const fakeLayout = (title: string, content: string, opts: { admin: boolean }) => `<title>${title}:${opts.admin}</title>${content}`;
    const okRes = await addonPageResponse("Test", fakeLayout, null, async () => "<p>ok</p>", {
      admin: true,
      headers: { "Content-Security-Policy": csp },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Content-Security-Policy")).toBe(csp);

    const errRes = await addonPageResponse("Test", fakeLayout, null, async () => { throw new Error("boom"); }, {
      admin: true,
      headers: { "Content-Security-Policy": csp },
    });
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("Content-Security-Policy")).toBe(csp);
  });
});

describe("shared client DOM guards", () => {
  test("dialog drag-to-close ignores clicks whose mousedown started inside the dialog", () => {
    const appUiClient = readFileSync(join(import.meta.dir, "../lib/assets/app-ui.client.js"), "utf8");
    expect(appUiClient).not.toContain("nameserverNoticeHtml");
    expect(appUiClient).not.toContain("zoneChoiceHtml");

    const listeners: Record<string, Array<(event: unknown) => void>> = {};
    class FakeDialog {
      open = true;
      closed = 0;
      getBoundingClientRect() { return { left: 100, right: 300, top: 100, bottom: 300 }; }
      close() { this.closed++; this.open = false; }
    }
    const stubDoc = {
      cookie: "",
      documentElement: { classList: { toggle() {}, contains: () => false } },
      body: { style: {} },
      activeElement: null,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type: string, cb: (event: unknown) => void) {
        (listeners[type] ??= []).push(cb);
      },
    };
    const stubWin = {
      addEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      scrollX: 0,
      scrollY: 0,
      scrollTo() {},
    };
    new Function(
      "document", "window", "location", "history", "HTMLDialogElement", "clpHoldSelectWidths",
      appUiClient,
    )(stubDoc, stubWin, { hash: "" }, {}, FakeDialog, () => {});

    const dialog = new FakeDialog();
    const fire = (type: string, target: unknown, clientX: number, clientY: number) => {
      for (const cb of listeners[type] ?? []) cb({ target, clientX, clientY });
    };

    // Drag started inside a field (target is not dialog) and released on backdrop: must NOT close.
    fire("mousedown", { tagName: "INPUT" }, 150, 150);
    fire("click", dialog, 10, 10);
    expect(dialog.closed).toBe(0);

    // Drag started inside dialog box and released on backdrop: must NOT close.
    fire("mousedown", dialog, 150, 150);
    fire("click", dialog, 10, 10);
    expect(dialog.closed).toBe(0);

    // Direct press and click on backdrop: closes dialog.
    fire("mousedown", dialog, 10, 10);
    fire("click", dialog, 10, 10);
    expect(dialog.closed).toBe(1);
  });

  test("planChangesHtml escapes change.action in class attribute", () => {
    const appUiClient = readFileSync(join(import.meta.dir, "../lib/assets/app-ui.client.js"), "utf8");
    const escMatch = appUiClient.match(/function escHtml[\s\S]*?\n\}/);
    const { planChangesHtml } = new Function(`${escMatch![0]}\n${CLOUDFLARE_PLAN_JS}\nreturn { planChangesHtml };`)() as {
      planChangesHtml: (changes: Array<{ action: string; subject: string; detail: string }>, prefix: string) => string;
    };
    const html = planChangesHtml([{ action: 'x" onclick="alert(1)', subject: "A", detail: "1.2.3.4" }], "dns");
    expect(html).not.toContain('onclick="alert(1)"');
    expect(html).toContain("dns-x&#34; onclick=&#34;alert(1)");
  });
});

describe("static asset responses", () => {
  test("acceptsGzip parses Accept-Encoding codings and q-values", () => {
    const req = (acceptEncoding?: string) => new Request("https://panel.example.test/asset.js", {
      headers: acceptEncoding === undefined ? {} : { "Accept-Encoding": acceptEncoding },
    });
    expect(acceptsGzip(req("gzip, deflate, br"))).toBe(true);
    expect(acceptsGzip(req("br, deflate"))).toBe(false);
    expect(acceptsGzip(req("gzip;q=0"))).toBe(false);
    expect(acceptsGzip(req("gzip;q=0.000"))).toBe(false);
    expect(acceptsGzip(req("gzip; q = 0.0"))).toBe(false);
    expect(acceptsGzip(req("gzip;foo=bar;q=0"))).toBe(false);
    expect(acceptsGzip(req("gzip;q=0.5"))).toBe(true);
    expect(acceptsGzip(req("gzip;q=invalid"))).toBe(true);
    expect(acceptsGzip(req("x-gzip"))).toBe(true);
    expect(acceptsGzip(req("GZIP"))).toBe(true);
    expect(acceptsGzip(req("gzip-extra"))).toBe(false);
    expect(acceptsGzip(req(""))).toBe(false);
    expect(acceptsGzip(req())).toBe(false);
  });

  test("staticAssetResponse serves gzipped files compressed or decompressed based on Accept-Encoding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-static-asset-"));
    try {
      const source = "export const message = 'hello from vendor asset';\n".repeat(32);
      const gzPath = join(dir, "vendor.js");
      const gzBytes = Bun.gzipSync(new TextEncoder().encode(source), { level: 9 });
      writeFileSync(gzPath, gzBytes);

      const cachePolicy = { headers: { "Cache-Control": "public, max-age=31536000, immutable" } };
      const gzReq = new Request("https://panel.example.test/vendor.js", { headers: { "Accept-Encoding": "gzip, deflate, br" } });
      const compressed = await staticAssetResponse(gzReq, gzPath, "text/javascript; charset=utf-8", cachePolicy);
      expect(compressed.status).toBe(200);
      expect(compressed.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
      expect(compressed.headers.get("Content-Encoding")).toBe("gzip");
      expect(compressed.headers.get("Vary")).toBe("Accept-Encoding");
      expect(compressed.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(compressed.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const returnedBytes = new Uint8Array(await compressed.arrayBuffer());
      expect(new TextDecoder().decode(Bun.gunzipSync(returnedBytes))).toBe(source);

      // Cached raw bytes stay intact across repeated gzip and fallback reads.
      const compressedAgain = await staticAssetResponse(gzReq, gzPath, "text/javascript; charset=utf-8", cachePolicy);
      expect(compressedAgain.headers.get("Content-Encoding")).toBe("gzip");
      expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await compressedAgain.arrayBuffer())))).toBe(source);

      for (const req of [
        new Request("https://panel.example.test/vendor.js"),
        new Request("https://panel.example.test/vendor.js", { headers: { "Accept-Encoding": "gzip;q=0" } }),
        new Request("https://panel.example.test/vendor.js", { headers: { "Accept-Encoding": "br, deflate" } }),
      ]) {
        const plain = await staticAssetResponse(req, gzPath, "text/javascript; charset=utf-8", cachePolicy);
        expect(plain.status).toBe(200);
        expect(plain.headers.get("Content-Encoding")).toBeNull();
        expect(plain.headers.get("Vary")).toBe("Accept-Encoding");
        expect(plain.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
        expect(await plain.text()).toBe(source);
      }

      // Existing Vary header is preserved rather than overwritten.
      const mergedVary = await staticAssetResponse(gzReq, gzPath, "text/javascript; charset=utf-8", {
        headers: { Vary: "Origin", "Cache-Control": "public, max-age=31536000, immutable" },
      });
      expect(mergedVary.headers.get("Vary")).toBe("Origin, Accept-Encoding");
      expect(mergedVary.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("staticAssetResponse serves uncompressed files directly without Content-Encoding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-static-plain-"));
    try {
      const source = "console.log('plain dev asset');\n";
      const plainPath = join(dir, "plain.js");
      writeFileSync(plainPath, source);

      for (const headers of [{}, { "Accept-Encoding": "gzip, deflate, br" }] as Record<string, string>[]) {
        const res = await staticAssetResponse(
          new Request("https://panel.example.test/plain.js", { headers }),
          plainPath,
          "text/javascript; charset=utf-8",
          { headers: { "Cache-Control": "public, max-age=31536000, immutable" } },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Encoding")).toBeNull();
        expect(res.headers.get("Vary")).toBe("Accept-Encoding");
        expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
        expect(await res.text()).toBe(source);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
