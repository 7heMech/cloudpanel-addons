// Every verb `clp-addons action git` takes, and who may ask root for it from the web.
export const GIT_VERBS = {
  sites: { web: "admin" },
  domains: { web: "delegated-read" },
  status: { web: "delegated-read" },
  configure: { web: "delegated-write" },
  forget: { web: "delegated-write" },
  keygen: { web: "delegated-write" },
  "webhook-enable": { web: "delegated-write" },
  "webhook-disable": { web: "delegated-write" },
  // A push-to-deploy delivery, before any session: the token in its URL is
  // the credential, and only root can read the token.
  hook: { web: "pre-gate" },
  deploy: { web: "delegated-write" },
  job: { web: "delegated-read" },
  jobs: { web: "admin" },
  "watch-job": { web: "delegated-read", stream: "one-way" },
  run: { web: false, why: "the deployment runner, started only by the transient unit the deploy path launches" },
  prune: { web: false, why: "retention sweeping, run by the reconcile timer" },
} as const;
