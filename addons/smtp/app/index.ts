import { actionReply, createAddonApp, jsonResponse, type PostRoute } from "../../../lib/app-http";
import { unwrapAction } from "../../../lib/gateway-client";
import { smtpService, type SmtpChangeVerb } from "./service";
import { dashboardContent, dashboardView, layout } from "./views";

const MAX_SMTP_BODY = 256 * 1024;

const CHANGES: Record<string, SmtpChangeVerb> = {
  "/api/profiles": "save-profile",
  "/api/profiles/delete": "delete-profile",
  "/api/assign": "assign",
  "/api/default": "set-default",
  "/api/grants": "save-grants",
};

const changeRoutes: Record<string, PostRoute> = Object.fromEntries(
  Object.entries(CHANGES).map(([route, verb]) => [
    route,
    {
      maxBodyBytes: MAX_SMTP_BODY,
      handle: async (_ctx, body) => {
        const result = await smtpService.change(verb, body);
        if (result.ok && result.data) return jsonResponse({ ...result, html: dashboardContent(result.data) });
        return jsonResponse(result, { status: 400 });
      },
    } satisfies PostRoute,
  ]),
);

export const handle = createAddonApp({
  page: {
    title: "SMTP Relay",
    layout,
    admin: true,
    render: async () => dashboardView(unwrapAction(await smtpService.state(), "SMTP state is unavailable")),
  },
  post: {
    "/api/test": {
      maxBodyBytes: MAX_SMTP_BODY,
      handle: async (_ctx, body) => actionReply(await smtpService.test(body)),
    },
    "/api/plugins/find": { handle: async () => actionReply(await smtpService.findPlugins()) },
    "/api/plugins/import": {
      maxBodyBytes: MAX_SMTP_BODY,
      handle: async (_ctx, body) => {
        const result = await smtpService.importPlugins(body);
        if (result.ok && result.data) return jsonResponse({ ...result, html: dashboardContent(result.data.state) });
        return jsonResponse(result, { status: 400 });
      },
    },
    ...changeRoutes,
  },
});
