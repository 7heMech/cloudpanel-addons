// Every verb `clp-addons action resource-limits` takes, and who may ask root for it from the web.
export const RESOURCE_LIMITS_VERBS = {
  "set-memory": { web: "admin" },
  "restart-mysql": { web: "admin" },
  list: { web: "admin" },
  site: { web: "admin" },
  "save-category": { web: "admin" },
  "delete-category": { web: "admin" },
  assign: { web: "admin" },
  "set-default": { web: "admin" },
  "set-storage": { web: "admin" },
  // The count of every site's files, a background job that these follow.
  job: { web: "admin" },
  "watch-job": { web: "admin", stream: "one-way" },
  run: { web: false, why: "the count's runner, started only by the transient unit set-storage and the check launch" },
  "mail-storage": { web: false, why: "the storage check starts it in a unit of its own, so nothing waits for mail" },
  "withdraw-storage": { web: false, why: "run by disable, before the addon is off" },
  "resume-storage": { web: false, why: "run by enable, for limits that were on when the addon was disabled" },
  reconcile: { web: false, why: "walks the whole fleet; run in-process by the new-site watcher and repair" },
} as const;
