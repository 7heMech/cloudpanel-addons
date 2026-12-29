import { MEMORY_ERROR, memoryChange } from "../memory";
import { createAddonApp, jsonResponse, validateDomain } from "../../../lib/app-http";
import { unwrapAction } from "../../../lib/gateway-client";
import { jobApiRoute } from "../../../lib/job-stream";
import { resourceLimitsService } from "./service";
import { dashboardView, layout, siteCardHtml } from "./views";

const MAX_LIMITS_BODY = 256 * 1024;

async function change(result: Awaited<ReturnType<typeof resourceLimitsService.state>>): Promise<Response> {
  if (!result.ok || !result.data) return jsonResponse(result, 400);
  return jsonResponse({ ...result, html: dashboardView(result.data) });
}

export const handle = createAddonApp({
  page: {
    title: "Resource Limits",
    layout,
    admin: true,
    render: async () => dashboardView(unwrapAction(await resourceLimitsService.state(), "PHP pool settings are unavailable")),
  },
  get: {
    // The page drawn anew once the count of files has ended.
    "/api/view": async () => change(await resourceLimitsService.state()),
    // What CloudPanel's own site Settings tab shows: the limits one site ended up
    // with, as markup in the panel's classes. Read-only, so no CSRF cookie and no
    // mutation ever reaches this route.
    "/site-card": async ({ url }) => {
      const domain = validateDomain(url.searchParams.get("domain") ?? "");
      if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
      const result = await resourceLimitsService.site(domain);
      if (!result.ok || !result.data) return jsonResponse({ ok: false, error: result.error ?? "unavailable" }, 404);
      return jsonResponse({ ok: true, html: siteCardHtml(result.data) });
    },
  },
  post: {
    "/api/memory": {
      maxBodyBytes: MAX_LIMITS_BODY,
      handle: async (_ctx, body) => {
        const wanted = memoryChange(body);
        if (!wanted) return jsonResponse({ ok: false, error: MEMORY_ERROR }, 400);
        const saved = await resourceLimitsService.setMemory(wanted);
        if (!saved.ok) return jsonResponse(saved, 400);
        return change(await resourceLimitsService.state());
      },
    },
    "/api/mysql-restart": {
      maxBodyBytes: MAX_LIMITS_BODY,
      handle: async () => {
        const restarted = await resourceLimitsService.restartMysql();
        const result = await resourceLimitsService.state();
        // Refused or failed, the card is drawn again too, so it shows what MySQL is doing now.
        if (!restarted.ok) {
          return jsonResponse({ ...restarted, data: result.ok && result.data ? { html: dashboardView(result.data) } : undefined }, 400);
        }
        return change(result);
      },
    },
    "/api/categories": {
      maxBodyBytes: MAX_LIMITS_BODY,
      handle: async (_ctx, body) => change(await resourceLimitsService.saveCategory(body)),
    },
    "/api/categories/delete": {
      maxBodyBytes: MAX_LIMITS_BODY,
      handle: async (_ctx, body) => change(await resourceLimitsService.deleteCategory(body.id)),
    },
    "/api/assign": {
      maxBodyBytes: MAX_LIMITS_BODY,
      handle: async (_ctx, body) => change(await resourceLimitsService.assign(body)),
    },
    "/api/storage": {
      maxBodyBytes: MAX_LIMITS_BODY,
      handle: async (_ctx, body) => change(await resourceLimitsService.setStorage(body)),
    },
    "/api/default": {
      maxBodyBytes: MAX_LIMITS_BODY,
      handle: async (_ctx, body) => change(await resourceLimitsService.setDefault(body.categoryId)),
    },
  },
  fallback: async ({ req, path, method }) => method === "GET" && path.startsWith("/api/jobs/")
    ? jobApiRoute({ req, path, method, getJob: resourceLimitsService.getJob, watchJob: resourceLimitsService.watchJob }) : null,
});
