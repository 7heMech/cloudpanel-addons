// Every verb `clp-addons action stager` takes, and who may ask root for it from the web.
export const STAGER_VERBS = {
  sites: { web: "delegated-read" },
  clone: { web: "delegated-write" },
  promote: { web: "delegated-write" },
  describe: { web: "delegated-read" },
  jobs: { web: "delegated-read" },
  mail: { web: "admin" },
  "set-mail": { web: "admin" },
  prune: { web: "admin" },
  job: { web: "delegated-read" },
  "watch-job": { web: "delegated-read", stream: "one-way" },
  run: { web: false, why: "the job runner, started only by the transient unit the create path launches" },
} as const;
