// Every verb `clp-addons action smtp` takes, and who may ask root for it from the web.
// Keep runtime imports out of this file; type-only imports are erased at build time.
import type { SmtpState, SmtpTestResult } from "./action";

export const SMTP_VERBS = {
  list: { web: "admin" },
  // Another server or account for the profile System Tweaks' account emails go through.
  "save-profile": { web: "admin", stepUp: "change" },
  "delete-profile": { web: "admin" },
  assign: { web: "admin" },
  "set-default": { web: "admin" },
  "save-grants": { web: "admin" },
  test: { web: "admin" },
  reconcile: { web: false, why: "run by repair and on enable" },
  "sync-sites": { web: false, why: "run by the new-site watcher" },
  deactivate: { web: false, why: "run locally during disable" },
} as const;

export interface SmtpVerbResults extends Record<keyof typeof SMTP_VERBS, unknown> {
  list: SmtpState;
  "save-profile": SmtpState;
  "delete-profile": SmtpState;
  assign: SmtpState;
  "set-default": SmtpState;
  "save-grants": SmtpState;
  test: SmtpTestResult;
  reconcile: { repaired: number; joined: number };
  "sync-sites": { joined: number };
  deactivate: { deactivated: true };
}
