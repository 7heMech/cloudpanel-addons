// Every verb `clp-addons action firewall` takes, and who may ask root for it from the web.
// `lock` marks the protections `clp-addons lock firewall` holds: while locked, the web may
// only switch them on, and cannot disable the addon. `stepUp` marks what needs a fresh
// second factor to switch off: those protections, Cloudflare-only sites and its new-site default,
// the Cloudflare-only cloud firewalls, and any lowering of Panel access or the edge defaults.
export const FIREWALL_VERBS = {
  list: { web: "admin" },
  set: { web: "admin", stepUp: "enabled-no" },
  policy: { web: "admin", stepUp: "enabled-no" },
  "set-visitor-ip": { web: "admin", lock: "on", stepUp: "off" },
  reconcile: { web: false, why: "run by hand; the new-site watcher and repair run the same pass in-process" },
  protocols: { web: "admin" },
  "set-protocol": { web: "admin" },
  "set-protocols": { web: "admin" },
  hetzner: { web: "admin" },
  "hetzner-connect": { web: "admin" },
  "hetzner-disconnect": { web: "admin" },
  "hetzner-switch": { web: "admin", stepUp: "enabled-no" },
  netcup: { web: "admin" },
  "netcup-connect": { web: "admin" },
  "netcup-poll": { web: "admin" },
  "netcup-disconnect": { web: "admin" },
  "netcup-switch": { web: "admin", stepUp: "enabled-no" },
  "panel-gate": { web: "admin" },
  "panel-gate-switch": { web: "admin", stepUp: "lower" },
  "panel-gate-cleanup": { web: false, why: "run by disable for what Cloudflare still has of Cloudflare Access and to reopen 8443 at Hetzner or netcup; the pass repair queues does the same" },
  "provider-sync": { web: false, why: "the pass repair queues for Cloudflare, Hetzner and netcup" },
  "panel-tunnel": { web: "admin" },
  "edge-check": { web: "admin" },
  "edge-save": { web: "admin", stepUp: "lower" },
  "edge-confirm": { web: "admin", stepUp: "lower" },
  "edge-review-zones": { web: "admin" },
  "edge-zone-choice": { web: "admin" },
} as const;
