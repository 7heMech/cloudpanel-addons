// Every verb `clp-addons action redirects` takes, and who may ask root for it from the web.
// Keep runtime imports out of this file; type-only imports are erased at build time.
import type { CreateSiteHelper, RedirectsReply, RedirectsState, SyncSitesResult } from "./action";

export const REDIRECTS_VERBS = {
  list: { web: "admin" },
  check: { web: "admin" },
  "set-automatic": { web: "admin" },
  "save-redirect": { web: "admin" },
  "delete-redirect": { web: "admin" },
  "review-redirect": { web: "admin" },
  confirm: { web: "admin" },
  "find-redirects": { web: "admin" },
  "take-over": { web: "admin" },
  "choose-zone": { web: "admin" },
  "save-connection": { web: "admin" },
  "remove-connection": { web: "admin" },
  "create-site-helper": { web: "admin" },
  reconcile: { web: false, why: "the full check, run by the worker repair queues" },
  "sync-sites": { web: false, why: "run by the new-sites watcher when CloudPanel creates a site" },
} as const;

export interface RedirectsVerbResults extends Record<keyof typeof REDIRECTS_VERBS, unknown> {
  list: RedirectsState;
  check: RedirectsReply;
  "set-automatic": RedirectsReply;
  "save-redirect": RedirectsReply;
  "delete-redirect": RedirectsReply;
  "review-redirect": RedirectsReply;
  confirm: RedirectsReply;
  "find-redirects": RedirectsReply;
  "take-over": RedirectsReply;
  "choose-zone": RedirectsReply;
  "save-connection": RedirectsReply;
  "remove-connection": RedirectsReply;
  "create-site-helper": CreateSiteHelper;
  reconcile: { checked: number };
  "sync-sites": SyncSitesResult;
}
