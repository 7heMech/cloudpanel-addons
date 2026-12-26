// Every verb `clp-addons action dns` takes, and who may ask root for it from the web.
export const DNS_VERBS = {
  list: { web: "admin" },
  check: { web: "admin" },
  "save-profile": { web: "admin" },
  "delete-profile": { web: "admin" },
  "set-automatic": { web: "admin" },
  "zone-account": { web: "admin" },
  assign: { web: "admin" },
  "set-default": { web: "admin" },
  confirm: { web: "admin" },
  "save-connection": { web: "admin" },
  "remove-connection": { web: "admin" },
  "choose-zone": { web: "admin" },
  "save-mailcow": { web: "admin" },
  "remove-mailcow": { web: "admin" },
  "save-server": { web: "admin" },
  "panel-host-helper": { web: "admin" },
  "set-panel-host": { web: "admin" },
  "remove-records": { web: "admin" },
  "forget-records": { web: "admin" },
  "undo-takeover": { web: "admin" },
  "dismiss-takeover": { web: "admin" },
  "leave-unmanaged": { web: "admin" },
  "keep-published": { web: "admin" },
  "add-domain": { web: "admin" },
  "remove-domain": { web: "admin" },
  // Called from the page a new site lands on and from its SSL/TLS page, by
  // whoever can open it; a non-administrator is named with --as-user and held
  // to their own sites.
  provision: { web: "panel-user" },
  "site-status": { web: "panel-user" },
  // Site-scoped delegated DNS tab and SSL/TLS actions; gateway verifies
  // session and root-owned manager/access.json, and root enforces site ownership.
  "site-detail": { web: "delegated-read" },
  "site-sync": { web: "delegated-write" },
  "site-retry-ssl": { web: "delegated-write" },
  "site-txt-add": { web: "delegated-write" },
  "site-txt-delete": { web: "delegated-write" },
  reconcile: { web: false, why: "the full check, run by the worker repair queues" },
  "sync-sites": { web: false, why: "run by the new-site watcher" },
  "sync-panel-host": { web: false, why: "run by the certificate watcher" },
} as const;
