import { expect, test } from "bun:test";
import { compressedResponse, htmlResponse, jsonResponse, newCsrfToken, policyHeaders } from "../lib/app-http";
import { redirectToLogin } from "../lib/sso-auth";

const page = `<!doctype html>${"<p>site.example.com</p>".repeat(2000)}`;
const handlers: Record<string, () => Response> = {
  "/page": () => htmlResponse(page, { csrf: newCsrfToken(), headers: new Headers([["Set-Cookie", "a=1"]]) }),
  "/json": () => jsonResponse({ rows: Array(500).fill("example.com") }),
  "/small": () => jsonResponse({ ok: true }),
  "/encoded": () => jsonResponse({ rows: Array(500).fill("example.com") }, { headers: { "Content-Encoding": "br", Vary: "Accept" } }),
  "/login": () => redirectToLogin(),
  "/events": () => new Response(new ReadableStream({
    async start(c) { c.enqueue("data: 1\n\n"); await Bun.sleep(400); c.enqueue("data: 2\n\n"); c.close(); },
  }), { headers: policyHeaders("text/event-stream", { "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" }) }),
};
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => compressedResponse(req, handlers[new URL(req.url).pathname]!()) });
const raw = (path: string, encoding = "gzip, br", method = "GET") =>
  fetch(new URL(path, server.url), { method, headers: { "Accept-Encoding": encoding }, redirect: "manual", decompress: false });


test("pages and JSON are gzipped with their headers and both cookies kept", async () => {
  const res = await raw("/page");
  expect(res.headers.get("Content-Encoding")).toBe("gzip");
  expect(res.headers.get("Vary")).toBe("Accept-Encoding");
  expect(res.headers.getSetCookie()).toHaveLength(2);
  expect(res.headers.get("Content-Security-Policy") ?? res.headers.get("X-Content-Type-Options")).toBeTruthy();
  const bytes = await res.bytes();
  expect(bytes.length).toBeLessThan(page.length / 10);
  expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(bytes)))).toBe(page);
  expect((await raw("/json")).headers.get("Content-Encoding")).toBe("gzip");
});

test("small and already encoded answers, clients without gzip and the login redirect stay as they are", async () => {
  expect((await raw("/small")).headers.get("Content-Encoding")).toBeNull();
  const encoded = await raw("/encoded");
  expect([encoded.headers.get("Content-Encoding"), encoded.headers.get("Vary")]).toEqual(["br", "Accept"]);
  const plain = await raw("/page", "br");
  expect(plain.headers.get("Content-Encoding")).toBeNull();
  expect(await plain.text()).toBe(page);
  const login = await raw("/login");
  expect([login.status, login.headers.get("Content-Encoding"), login.headers.get("Vary"), login.headers.get("Content-Length")]).toEqual([302, null, null, null]);
});

test("events arrive as they are written", async () => {
  const start = performance.now();
  const reader = (await raw("/events")).body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe("data: 1\n\n");
  expect(performance.now() - start).toBeLessThan(300);
});
