// Every verb `clp-addons action manager` takes. The manager is not an addon,
// but enabling one and replacing the binary are root work an administrator
// asks for from the web, so they go through the same gateway.
export const MANAGER_VERBS = {
  enable: { web: "admin" },
  // Disabling an addon root could lock needs a fresh second factor.
  disable: { web: "admin", stepUp: "disable-lockable" },
  update: { web: "admin" },
  job: { web: "admin" },
  "watch-job": { web: "admin", stream: "one-way" },
  // Which New and Changed badges an administrator has opened, keyed by addon name.
  "news-seen": { web: "admin" },
  "mark-news-seen": { web: "admin" },
  // The CloudPanel files the addons are leaving alone after a change they cannot prove fits.
  holds: { web: "admin" },
  // Renders every addon's block in the panel's shared templates again; an
  // addon that reconciled only its own would strip the others.
  reconcile: { web: "admin" },
  // Setup for the administrator --user names, and the guides they started, skips and marks.
  setup: { web: "admin" },
  "setup-pref": { web: "admin" },
  // Shared Cloudflare API connections, used by DNS, Redirects, and Firewall.
  "cloudflare-list": { web: "admin" },
  "cloudflare-save": { web: "admin" },
  "cloudflare-remove": { web: "admin" },
  "cloudflare-check": { web: "admin" },
  // Root's opt-in to sharing addon usage with the daily update check; no flag reads it.
  "usage-sharing": { web: "admin" },
  // Step-up: a fresh 2FA code or passkey from the caller's own session.
  "step-up-options": { web: "own-account" },
  "step-up-verify": { web: "own-account" },
  // Delegated, site-scoped non-admin access policy and caller introspection.
  "my-access": { web: "own-account" },
  "access-get": { web: "admin" },
  "access-save": { web: "admin", stepUp: "raise-access" },
  run: { web: false, why: "the job runner, started only by the transient unit enable, disable and update launch" },
} as const;
