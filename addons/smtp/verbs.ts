// Every verb `clp-addons action smtp` takes, and who may ask root for it from the web.
// Keep runtime imports out of this file; type-only imports are erased at build time.
import type { SmtpImportResult, SmtpPluginSite, SmtpState, SmtpTestResult } from "./action";

export const SMTP_VERBS = {
  list: { web: "admin" },
  "save-profile": { web: "admin" },
  "delete-profile": { web: "admin" },
  assign: { web: "admin" },
  "set-default": { web: "admin" },
  "save-grants": { web: "admin" },
  test: { web: "admin" },
  "find-plugins": { web: "admin" },
  "import-plugins": { web: "admin" },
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
  "find-plugins": { sites: SmtpPluginSite[] };
  "import-plugins": SmtpImportResult;
  reconcile: { repaired: number; joined: number };
  "sync-sites": { joined: number };
  deactivate: { deactivated: true };
}
