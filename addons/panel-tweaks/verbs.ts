// Every verb `clp-addons action panel-tweaks` takes, and who may ask root for it from the web.
export const PANEL_TWEAKS_VERBS = {
  // Read by the script on CloudPanel's own Sites page, which every panel user
  // sees; a non-administrator is named with --as-user and gets their own rows.
  state: { web: "panel-user" },
  "set-tweaks": { web: "admin" },
  branding: { web: "admin" },
  "set-branding": { web: "admin" },
  // The logos and favicon the panel's pages, the login page among them, load.
  // Public by nature; root answers only an image a branding slot names.
  "branding-asset": { web: "pre-gate" },
  // Which of those images the addon pages and the installed app use, and
  // whether the panel can be installed.
  appearance: { web: "pre-gate" },
  // A size measurement, run as a background job that `job` and `watch-job` follow.
  measure: { web: "admin" },
  job: { web: "admin" },
  "watch-job": { web: "admin", stream: "one-way" },
  scan: { web: false, why: "the repair timer's sweep; the page starts a measure job instead" },
  run: { web: false, why: "the measurement runner, started only by the transient unit measure launches" },
} as const;
