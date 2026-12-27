import { isIP } from "node:net";
import type { AddonRequestContext } from "../../../lib/addon-definition";
import { createAddonApp, jsonResponse, type PostRoute } from "../../../lib/app-http";
import { unwrapAction, type ActionResult } from "../../../lib/gateway-client";
import { REBOOT_TIME_ERROR, SCHEDULE_ERROR, validRebootTime, validUpdateSchedule } from "../updates";
import type { SystemTweaksState } from "../registry";
import { BACKUP_COMPRESSION_ERROR, validBackupCompression } from "../backup-compression";
import { LOGIN_JAILS } from "../login-jails";
import { ACCOUNT_MAIL_SWITCHES } from "../account-changes";
import { lockState } from "../../../lib/root-locks";
import { SWITCH_VERBS, systemTweaksService } from "./service";
import { dashboardView, layout } from "./views";

const MAX_TWEAKS_BODY = 1024;

/** Every change answers with the page it leaves behind, so the browser repaints instead of reloading. */
function repaint(ctx: AddonRequestContext, result: ActionResult<SystemTweaksState>): Response {
  if (!result.ok || !result.data) return jsonResponse(result, 400);
  return jsonResponse({ ok: true, html: dashboardView(result.data, Date.now(), lockState("system-tweaks"), ctx.auth?.user) });
}

const switchRoutes: Record<string, PostRoute> = Object.fromEntries(
  SWITCH_VERBS.map((verb) => [
    `/api/${verb.replace(/^set-/, "")}`,
    {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be true or false" }, 400);
        return repaint(ctx, await systemTweaksService.setSwitch(verb, body.enabled));
      },
    } satisfies PostRoute,
  ]),
);

export const handle = createAddonApp({
  page: {
    title: "System Tweaks",
    layout,
    admin: true,
    render: async (ctx) => dashboardView(
      unwrapAction(await systemTweaksService.state(), "the system state is unavailable"),
      Date.now(),
      lockState("system-tweaks"),
      ctx.auth?.user,
    ),
  },
  post: {
    "/api/install-updates": { body: false, handle: async (ctx) => repaint(ctx, await systemTweaksService.installUpdates()) },
    "/api/install-fail2ban": { body: false, handle: async (ctx) => repaint(ctx, await systemTweaksService.installFail2ban()) },
    "/api/lock-settings": { body: false, handle: async (ctx) => repaint(ctx, await systemTweaksService.lockSettings()) },
    ...switchRoutes,
    "/api/updates": {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        const wanted: Record<string, boolean | string> = {};
        for (const [key, value] of Object.entries(body)) {
          if (key === "schedule") {
            if (!validUpdateSchedule(value)) return jsonResponse({ ok: false, error: SCHEDULE_ERROR }, 400);
            wanted[key] = value;
            continue;
          }
          if (key === "rebootTime") {
            if (!validRebootTime(value)) return jsonResponse({ ok: false, error: REBOOT_TIME_ERROR }, 400);
            wanted[key] = value;
            continue;
          }
          if (typeof value !== "boolean") return jsonResponse({ ok: false, error: `${key} must be true or false` }, 400);
          wanted[key] = value;
        }
        return repaint(ctx, await systemTweaksService.setUpdates(wanted));
      },
    },
    "/api/panel-php": {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        if (typeof body.php !== "string") return jsonResponse({ ok: false, error: "php must be a version such as 8.4" }, 400);
        return repaint(ctx, await systemTweaksService.setPanelPhp(body.php));
      },
    },
    "/api/backup-compression": {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        if (!validBackupCompression(body)) return jsonResponse({ ok: false, error: BACKUP_COMPRESSION_ERROR }, 400);
        return repaint(ctx, await systemTweaksService.setBackupCompression(body));
      },
    },
    "/api/login-jails": {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        const wanted: { panel?: boolean; ssh?: boolean } = {};
        for (const key of ["panel", "ssh"] as const) {
          if (body[key] === undefined) continue;
          if (typeof body[key] !== "boolean") return jsonResponse({ ok: false, error: `${key} must be true or false` }, 400);
          wanted[key] = body[key];
        }
        if (!Object.keys(wanted).length) return jsonResponse({ ok: false, error: "no jail was named" }, 400);
        return repaint(ctx, await systemTweaksService.setLoginJails(wanted));
      },
    },
    "/api/account-mail": {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        const wanted: Record<string, boolean> = {};
        for (const key of ACCOUNT_MAIL_SWITCHES) {
          if (body[key] === undefined) continue;
          if (typeof body[key] !== "boolean") return jsonResponse({ ok: false, error: `${key} must be true or false` }, 400);
          wanted[key] = body[key];
        }
        if (!Object.keys(wanted).length) return jsonResponse({ ok: false, error: "no account email was named" }, 400);
        return repaint(ctx, await systemTweaksService.setAccountMail(wanted));
      },
    },
    "/api/account-mail-sender": {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        if (typeof body.from !== "string" || !(body.profileId === null || typeof body.profileId === "string")) {
          return jsonResponse({ ok: false, error: "a From address and what to send through are required" }, 400);
        }
        return repaint(ctx, await systemTweaksService.setAccountMailSender({ from: body.from, profileId: body.profileId, user: ctx.auth?.user ?? "" }));
      },
    },
    "/api/unban": {
      maxBodyBytes: MAX_TWEAKS_BODY,
      handle: async (ctx, body) => {
        if (!(LOGIN_JAILS as readonly unknown[]).includes(body.jail) || typeof body.ip !== "string" || !isIP(body.ip)) {
          return jsonResponse({ ok: false, error: "a jail and an IP address are required" }, 400);
        }
        return repaint(ctx, await systemTweaksService.unban(body.jail as string, body.ip));
      },
    },
  },
});
