import { actionReply, createAddonApp, jsonResponse, newCsrfToken, type PostRoute } from "../../../lib/app-http";
import { unwrapAction } from "../../../lib/gateway-client";
import { redirectsService, type RedirectsChangeVerb } from "./service";
import { dashboardContent, dashboardView, layout } from "./views";

const MAX_REDIRECTS_BODY = 256 * 1024;

const CHANGES: Record<string, RedirectsChangeVerb> = {
  "/api/check": "check",
  "/api/automatic": "set-automatic",
  "/api/redirects": "save-redirect",
  "/api/redirects/delete": "delete-redirect",
  "/api/redirects/review": "review-redirect",
  "/api/redirects/find": "find-redirects",
  "/api/redirects/take-over": "take-over",
  "/api/confirm": "confirm",
  "/api/zone": "choose-zone",
  "/api/connections": "save-connection",
  "/api/connections/remove": "remove-connection",
};

const changeRoutes: Record<string, PostRoute> = Object.fromEntries(
  Object.entries(CHANGES).map(([route, verb]) => [
    route,
    {
      maxBodyBytes: MAX_REDIRECTS_BODY,
      handle: async (_ctx, body) => {
        const result = await redirectsService.change(verb, body);
        if (result.ok && result.data) return jsonResponse({ ...result, html: dashboardContent(result.data) });
        return jsonResponse(result, { status: 400 });
      },
    } satisfies PostRoute,
  ]),
);

export const handle = createAddonApp({
  page: {
    title: "Redirects",
    layout,
    admin: true,
    render: async () => dashboardView(unwrapAction(await redirectsService.state(), "Redirects state is unavailable")),
  },
  get: {
    "/api/session": () => jsonResponse({ ok: true }, { csrf: newCsrfToken() }),
    "/api/create-site-helper": async () => actionReply(await redirectsService.createSiteHelper()),
  },
  post: changeRoutes,
});
