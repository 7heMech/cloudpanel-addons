# Repository guidance

- Keep `README.md` brief and user-facing: describe installation, everyday use,
  and links to the few operator guides users need.
- Record current architecture, security, constraints, and rationale in the
  matching `docs/decisions/*.md` file. Do not add history or superseded designs.
- Update or remove affected documentation in the same change as the code. Check
  every claim against the current implementation before keeping it.
- Keep operator procedures in their focused guide, such as
  `docs/instatic-backups.md`; keep implementation detail in Decisions.
- Add a Decisions category only when none of the existing files fits. Keep
  `docs/DECISIONS.md` as an index.
- An addon's `changed` list in its `addon.ts` has one short sentence for a whole
  release, tagged with the stable release, such as `2.5.0`, never an rc: only the
  key parts, in plain words. Reword that sentence instead of adding another.
  Details, and what an operator must do, go in the release notes.
- After a pull request merges into `dev`, add one line for it to the open
  release pull request's body (`dev` into `main`); that body becomes the
  release notes.
- Before every release, check `CLOUDPANEL_RANGE` in `lib/cloudpanel-version.ts`:
  - `max`: raise it to the newest CloudPanel, once the release was checked on it.
  - `min`: raise it only when the release no longer works or is no longer safe on
    the older CloudPanel, such as after dropping a protection the newer one has
    built in. Servers below `min` cannot install or update to the release, so add
    the last stable release for them, with its own `min`, to `previous`. Say in
    the release notes that a server on an addons release before 1.4.0 must update
    CloudPanel first, since nothing stops its update.
  - `previous`: after a later fix release for an older CloudPanel, point its entry
    at that release.
- Keep `clp-addons help` terser than any doc: one line per operator command,
  with its options and no explanation. Leave out `action` and the commands only
  systemd, Postfix or the gateway run. Update it in the same change as an
  operator command.
- Write a test only if it fails when behaviour somebody relies on breaks. Skip
  copies of code, constants, CSS, markup or wording, checks of a mock, a library
  or the types, checks that removed things stay gone, assertions that cannot
  fail and duplicates of a stronger test.
- Type-check with `bun run typecheck` (`bun check --project tsconfig.tools.json`),
  not bare `bun check` or `tsc`: it is what CI runs, and it covers `tools/`,
  `worker/`, and `tests/`, which `tsconfig.json` leaves out.
- When a change grows something `bun run sizes` counts, first take out what it
  repeats or leaves unused. Raise a limit only for what is left, and say why in
  the pull request. Never save bytes by losing behavior, speed, text or tests, or
  with dense code. Keep functions at low cyclomatic complexity: early returns,
  tables over branches, small functions.
- Follow the layout patterns in `docs/decisions/platform.md` under Shared
  interface and Setup checklist: replace unconfigured multi-card pages with a
  focused first-run card, omit absent vendor cards, and split multi-concern
  pages with `.section-shell` instead of stacking every tool into one scroll.
- Before changing UI, read `docs/decisions/design.md`, and give it to every agent
  you ask for UI work or a draft. When a review settles a new rule of look or
  wording, add it there in the same change.
- Text in the UI never explains the obvious or what a button does.
- When changing UI, capture and inspect unconfigured, mid-setup, narrow, and
  dark views with `bun run preview:shot`.
- Never expose global or cross-tenant controls to non-admins, even with Site
  Write: keep API credentials, shared DNS profiles, whole-zone Cloudflare or
  WAF settings, the panel hostname, server-wide addons (System Tweaks,
  Firewall, Resource Limits, SMTP Relay, Terminal, Manager), and any site
  outside CloudPanel's `panelUserSites` strictly admin-only and enforced
  server-side.

## Seeing the UI

- `bun run preview:ui` serves every addon page with fictional data on
  `http://127.0.0.1:4100/addons/`.
- `bun run preview:shot /addons/ /addons/stager/` writes PNGs of those pages to
  `/tmp/clp-addons-ui` (starts the preview and bootstraps a headless Chromium
  itself); read the files to review a change visually.
- `bun run deploy:stg` builds and installs the binary on the staging CloudPanel
  box, whose panel is at `https://clp-stg.7he.dev/addons` through a Cloudflare
  Tunnel. The box is IPv6-only: SSH as `root` to
  `2a03:4000:2:95a:147b:36ff:fea4:2563` with
  `~/.ssh/cloudpanel-addons-dev-0bad61aa9144`. Use it for anything the preview
  cannot show, such as real panel data or injection into CloudPanel's own pages.
  The deploy never accepts an unknown host key. On a new workstation, check that
  `ssh-keyscan -t ed25519 <address> | ssh-keygen -lf -` prints
  `SHA256:PRegxgLbD/9CxtJAmUpY1Og7Yd1mm9hylA2qjW5V59o`, then append the
  `ssh-keyscan` line to `~/.ssh/known_hosts`.
