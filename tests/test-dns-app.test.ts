import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { handle } from "../addons/dns/app/index";
import { dnsService, forgetSiteDetail } from "../addons/dns/app/service";
import * as gatewayClient from "../lib/gateway-client";
import { ADMIN_AUTH, appRequest } from "./app-request";

afterEach(() => mock.restore());

const readiness = { managed: true, ready: true, reason: "DNS is in place", certificateNames: ["example.com"] };

test("provision scopes non-administrators to the authenticated account and returns readiness only", async () => {
  const provision = spyOn(dnsService, "provision").mockResolvedValue({ ok: true, data: readiness });
  const state = spyOn(dnsService, "state");
  for (const role of ["ROLE_USER", "ROLE_SITE_MANAGER"]) {
    const req = appRequest("/api/provision", "POST", { domain: "example.com", asUser: "admin", ssl: true });
    const response = await handle(req, "/api/provision", undefined, undefined, { user: "bob", roles: [role] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: readiness });
    expect(provision).toHaveBeenLastCalledWith("example.com", { asUser: "bob", ssl: true });
  }
  expect(state).not.toHaveBeenCalled();
});

test("provision returns zoneCreated and nameservers for non-administrators without reading full state", async () => {
  const created = {
    managed: true,
    ready: false,
    reason: "Zone newsite.example was just created; set its nameservers at the registrar: ns1.example.net, ns2.example.net",
    zone: "newsite.example",
    nameServers: ["ns1.example.net", "ns2.example.net"],
    provider: "powerdns" as const,
    zoneCreated: true,
    certificateNames: [],
  };
  const provision = spyOn(dnsService, "provision").mockResolvedValue({ ok: true, data: created });
  const state = spyOn(dnsService, "state");
  for (const role of ["ROLE_USER", "ROLE_SITE_MANAGER"]) {
    const req = appRequest("/api/provision", "POST", { domain: "newsite.example", ssl: true });
    const response = await handle(req, "/api/provision", undefined, undefined, { user: "bob", roles: [role] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: created });
    expect(provision).toHaveBeenLastCalledWith("newsite.example", { asUser: "bob", ssl: true });
  }
  expect(state).not.toHaveBeenCalled();
});

test("provision requires a session and the mutation guard before requesting root work", async () => {
  const provision = spyOn(dnsService, "provision");
  const req = () => appRequest("/api/provision", "POST", { domain: "example.com" });
  expect((await handle(req(), "/api/provision")).status).toBe(404);
  const unguarded = appRequest("/api/provision", "POST", { domain: "example.com" }, false);
  expect((await handle(unguarded, "/api/provision", undefined, undefined, { user: "bob", roles: ["ROLE_USER"] })).status).toBe(403);
  expect(provision).not.toHaveBeenCalled();
});

test("panel-host-helper returns local helper state over GET /api/panel-host-helper", async () => {
  const payload = {
    connected: true,
    automatic: false,
    hasCloudflare: true,
    hasPowerDns: false,
    zones: ["example.com"],
    zoneProviders: { "example.com": "cloudflare" as const },
    panelHost: "panel.example.com",
    serverIps: { ipv4: "203.0.113.10", ipv6: "2001:db8::10" },
  };
  const helper = spyOn(dnsService, "panelHostHelper").mockResolvedValue({ ok: true, data: payload });
  const response = await handle(new Request("http://127.0.0.1/api/panel-host-helper"), "/api/panel-host-helper", undefined, undefined, ADMIN_AUTH);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, data: payload });
  expect(helper).toHaveBeenCalledTimes(1);
});

test("POST /api/panel-host forwards prepareOnly to set-panel-host with mutation guard", async () => {
  const change = spyOn(dnsService, "change").mockResolvedValue({ ok: false, error: "Add a Cloudflare connection first" });
  const unguarded = appRequest("/api/panel-host", "POST", { name: "panel.example.com", prepareOnly: true }, false);
  expect((await handle(unguarded, "/api/panel-host", undefined, undefined, ADMIN_AUTH)).status).toBe(403);
  expect(change).not.toHaveBeenCalled();

  const req = appRequest("/api/panel-host", "POST", { name: "panel.example.com", prepareOnly: true });
  const response = await handle(req, "/api/panel-host", undefined, undefined, ADMIN_AUTH);
  expect(response.status).toBe(400);
  expect(change).toHaveBeenCalledWith("set-panel-host", { name: "panel.example.com", prepareOnly: true });
});

test("siteDetail skips caching a read that was invalidated while in flight, while caching normal reads", async () => {
  forgetSiteDetail();
  let releaseFirst!: () => void;
  let calls = 0;
  const gateway = spyOn(gatewayClient, "callGatewayAction").mockImplementation(async () => {
    calls++;
    const tag = calls === 1 ? "stale" : "fresh";
    if (calls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    return { ok: true, data: { domain: "cache.example.com", readyReason: tag } } as never;
  });

  const inFlight = dnsService.siteDetail("cache.example.com", { viewer: "admin" });
  // A write finishes while the read is still pending.
  forgetSiteDetail("cache.example.com");
  releaseFirst();
  expect((await inFlight).data?.readyReason).toBe("stale");

  // Because invalidation happened mid-flight, the stale read was not cached.
  expect((await dnsService.siteDetail("cache.example.com", { viewer: "admin" })).data?.readyReason).toBe("fresh");
  expect(gateway).toHaveBeenCalledTimes(2);

  // Subsequent read with no intervening invalidation hits the cache.
  expect((await dnsService.siteDetail("cache.example.com", { viewer: "admin" })).data?.readyReason).toBe("fresh");
  expect(gateway).toHaveBeenCalledTimes(2);
  forgetSiteDetail();
});

test("siteDetail never reuses a non-admin's read, since site ownership can change", async () => {
  forgetSiteDetail();
  const gateway = spyOn(gatewayClient, "callGatewayAction").mockImplementation(async () => ({ ok: true, data: { domain: "own.example.com" } }) as never);
  await dnsService.siteDetail("own.example.com", { viewer: "user:bob:read" });
  await dnsService.siteDetail("own.example.com", { viewer: "user:bob:read" });
  expect(gateway).toHaveBeenCalledTimes(2);
  forgetSiteDetail();
});
