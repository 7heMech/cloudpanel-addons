# Contributing to CloudPanel Addons

This guide covers local setup, repository layout, addon structure, security and UI rules, and testing. For deep architecture rationale, see [Decisions](docs/DECISIONS.md).

## Quickstart

Install the Bun version declared in `package.json` (`packageManager`, or see the Develop section in [README.md](README.md)) and [ShellCheck](https://www.shellcheck.net/) if you plan to edit `install.sh`.

```bash
bun install
bun run typecheck
bun run test
```

Common local commands:

- `bun run preview:ui`: serves every manager and addon page with fictional data on `http://127.0.0.1:4100/addons/`. Live-reloads when `.ts`, `.css`, or `.client.js` files change (`bunfig.toml` preloads `tools/dev-assets.ts` to inline CSS `@import` rules).
- `bun run preview:shot /addons/ /addons/stager/`: writes PNG screenshots to `/tmp/clp-addons-ui`. Starts the preview server if needed and downloads a local headless Chromium into `~/.cache` on first run (no root required). Supports `?dark`, addon state query flags such as `?setup` or `?cf=none`, `SIZE=390,844` for narrow viewports, `WAIT=3000` for pages that fetch after load, and `OUT=<dir>`.
- `bun run typecheck`: runs `bun check --project tsconfig.tools.json`. Use this instead of `tsc`, because it matches CI and checks `tools/`, `worker/`, and `tests/` in addition to the compiled binary sources.
- `bun run test`: runs the full unit test suite in isolated parallel workers.
- `bun test tests/test-maintenance.test.ts`: runs one test file.
- `bun test tests/test-web-verbs.test.ts --update-snapshot`: updates the gateway verb and non-admin route snapshot after an intentional verb or route access change.
- `bun run lint:install`: runs ShellCheck on `install.sh`.
- `bun run build`: compiles the standalone `clp-addons` binary for the host architecture into `dist/`.

## Repository map

The project ships as one compiled `clp-addons` binary that contains the CLI, the root gateway, the unprivileged web manager, and all addons.

| Path | Role |
| --- | --- |
| `cli/` | Root CLI entry point (`cli/index.ts`), install, update, repair, enable/disable toggles, template injection, systemd unit provisioning, and the root auth/action gateway (`cli/auth-action.ts`). |
| `manager/` | The web manager behind `clp-addons serve` (`manager/server.ts`), plus the Addons overview, Update, Setup, and Delegated Access pages (`index.ts`, `service.ts`, `views.ts`, `setup*.ts`, `access*.ts`) and root-side manager verbs (`action.ts`, `verbs.ts`). |
| `addons/<name>/` | One addon, registered explicitly in `addons/catalog.ts`. |
| `lib/` | Shared modules: filesystem paths (`paths.ts`), gateway protocol and client (`gateway-protocol.ts`, `gateway-client.ts`), HTTP guards and HTML shell (`app-http.ts`, `app-ui.ts`), CloudPanel auth and DB helpers (`sso-auth.ts`, `panel-db.ts`, `panel-users.ts`), Nginx transactions (`nginx-transaction.ts`), jobs (`job-store.ts`, `job-stream.ts`), and shared Cloudflare helpers (`lib/cloudflare/`). |
| `tools/` | Dev and release scripts: `preview-ui.ts`, `ui-shot.ts`, `dev-assets.ts`, `browser-assets.ts`, `build.ts`, `deploy-stg.ts`, `site.ts`, and `sign-release.ts`. |
| `tests/` | Unit and contract tests (`test-*.test.ts`), snapshots, fixtures, `timings.json`, and standalone integration scripts (`tests/integration/`). |
| `worker/` | The Cloudflare Worker behind `clp.7he.dev` (daily update check, opt-in usage stats, release mirror) and its D1 migrations. |
| `docs/` | Operator guides (`docs/<name>.md`) and architecture decisions (`docs/decisions/*.md`, indexed in `docs/DECISIONS.md`). |

Imports point one way, enforced by `tests/test-addon-catalog.test.ts`:

```text
cli/ -> manager/ -> addons/ -> lib/
```

`lib/` imports only `lib/` plus the dependency-free `verbs.ts` tables in `addons/` and `manager/`. Addons may import `lib/` and exported helpers from another addon, never `cli/` or `manager/`.

## Unprivileged manager and root actions

Two separate processes handle every web request:

1. **Unprivileged web manager (`clp-addons serve`)** runs as the locked `clp-addons` Unix account on `/run/clp-addons/manager.sock`, proxied by CloudPanel's Nginx at `/addons/`. It has no `sudo` rule, no Docker group membership, and no direct write access to CloudPanel or system config. All code under `addons/<name>/app/` and `manager/` (except `manager/action.ts`, `manager/setup.ts`, and `manager/step-up.ts`) runs here.
2. **Root gateway (`cli/auth-action.ts`)** listens on `/run/clp-addons/auth.sock` as root. On every connection it verifies the peer UID/GID and executable (`SO_PEERCRED` against `/usr/local/bin/clp-addons`), checks the requested addon and verb against the allowlist in `lib/gateway-protocol.ts`, enforces root locks, step-up 2FA, and delegated or own-account CloudPanel sessions, then spawns `/usr/local/bin/clp-addons action <addon> <verb> ...` as root.

Request flow:

```text
Browser -> Nginx (/addons/) -> manager/server.ts (unprivileged)
  -> addons/<name>/app/index.ts (HTTP route, CSRF/Origin check)
  -> addons/<name>/app/service.ts -> lib/gateway-client.ts
  -> /run/clp-addons/auth.sock -> cli/auth-action.ts (root)
  -> addons/<name>/action.ts (re-validates args, touches host, replies JSON)
```

Every verb in `addons/<name>/verbs.ts` declares who may call it from the web (`admin`, `site-manager`, `delegated-read`, `delegated-write`, `panel-user`, `own-account`, `pre-gate`, or `false` with a `why` explanation for root-only verbs). `verbs.ts` must import nothing so the root gateway can load the allowlist without importing addon code.

## Anatomy of an addon

Every addon lives under `addons/<name>/` and follows the same layout:

- `addon.ts`: exports an `AddonDefinition` (`lib/addon-definition.ts`). Declares metadata (`name`, `title`, `description`, `docs`, `added`, `changed`), `targets`, `handler`, `action`, access flags (`delegatable`, `selfScopedRoutes`, `preGate`), Setup checks (`setup`, `actionNeeded`), and lifecycle hooks (`activate`, `deactivate`, `withdraw`, `withdrawn`, `repair`, `newSites`, `certificates`, `firewall`, `panelBlock`, `conffiles`, `commands`). The catalog derives `/etc/clp-addons/<name>.conf` and `/var/lib/clp-addons/<name>` from `name` automatically.
- `verbs.ts`: pure constant table declaring every verb `action.ts` dispatches.
- `action.ts`: root-privileged verb dispatcher (`clp-addons action <name> <verb>`). Validates every argument independently, checks site ownership and locks, makes host changes, and replies through `replyToAction` (`lib/action.ts`).
- `app/index.ts`: unprivileged HTTP handler mounted at `/addons/<name>`. Handles page renders and `/api/*` routes, validates mutations with `guardMutation` or `readMutation` (`lib/app-http.ts`), and enforces non-admin scope.
- `app/service.ts`: unprivileged wrapper calling `callGatewayAction` or `streamGatewayAction` (`lib/gateway-client.ts`) and `fetchPanelInfo` (`lib/snapshot-reader.ts`). Terminal uses `app/sessions.ts` instead for WebSocket/duplex PTY streaming.
- `app/views.ts`: server-rendered HTML built with `renderLayout`, `renderFragment`, and shared UI helpers in `lib/app-ui.ts`. Imports colocated CSS and JS with `with { type: "text" }`.
- `app/*.css` and `app/*.client.js`: browser assets kept in their own files. CSS files can `@import` shared stylesheets from `lib/assets/`. Scripts are whitespace-minified during `bun run build` without renaming top-level functions (inline HTML handlers call them by name), and both CSS and JS must remain Twig-safe and must not rely on comments surviving minification.
- `inject/` (optional): Twig snippets injected into CloudPanel templates via `lib/panel-anchors.ts`. Most addons export them from `inject/targets.ts` (a few split them by feature, such as `addons/dns/inject/` and `addons/redirects/inject/`).
- `setup.ts` (optional): `SetupStep[]` and `ActionNeededCheck[]` definitions run as root for `/addons/setup`. Checks must read local state only, never external APIs or DNS.

## Modifying or adding an addon

### Modifying an existing addon

1. Read the addon's decision doc in `docs/decisions/<name>.md` and `addons/<name>/addon.ts` first so you know its constraints and hooks.
2. Keep unprivileged HTTP/UI edits inside `app/` and privileged system logic inside `action.ts` or root modules beside it.
3. If you add, rename, or change access on a verb, update `verbs.ts`, `action.ts`, and `app/service.ts` together, then run `bun test tests/test-gateway-verbs.test.ts` and `bun test tests/test-web-verbs.test.ts --update-snapshot`.
4. If you change UI markup, CSS, or client scripts, review it in `bun run preview:ui` and capture screenshots with `bun run preview:shot`.
5. Update `docs/decisions/<name>.md` and any operator guide in the same change.

### Adding a new addon

1. Create `addons/<name>/` with `verbs.ts`, `action.ts`, `app/index.ts`, `app/service.ts`, `app/views.ts`, `app/views.css`, `app/views.client.js`, `addon.ts`, and optional `inject/targets.ts` and `setup.ts`. Use a compact addon such as `addons/smtp/` (server-level) or `addons/maintenance/` (site-scoped, delegatable) as a reference.
2. Register the `AddonDefinition` in `addons/catalog.ts`. Order matters: server and panel addons come before site tools, and `newSites` hooks run in catalog order (`tests/test-addon-catalog.test.ts` checks this).
3. Register the verb table in `ADDON_VERBS` in `lib/gateway-protocol.ts`.
4. Add fictional data and preview routes in `tools/preview-ui.ts` so the UI can be developed and screenshotted locally.
5. Add unit tests in `tests/` and update the web-verb snapshot with `bun test tests/test-web-verbs.test.ts --update-snapshot`.
6. Write architecture and security decisions in `docs/decisions/<name>.md`, link it in `docs/DECISIONS.md`, add an operator guide in `docs/<name>.md` if operators need procedures, and list the addon in `README.md`.

## Security and UI rules

### Security boundaries

- Keep global and cross-tenant controls strictly administrator-only and enforced server-side. Never expose API credentials, shared DNS profiles, whole-zone Cloudflare or WAF settings, the panel hostname, server-wide addons (`system-tweaks`, `firewall`, `resource-limits`, `smtp`, `terminal`, `manager`), or any site outside CloudPanel's `panelUserSites` to non-admins, even with delegated `Site Write`.
- Treat the unprivileged manager as a convenience gate, not the sole check. Root actions must re-validate arguments, check `panelUserSites` or `panelUserOwnsSite` (`lib/panel-users.ts`), and check `manager/access.json` (`lib/delegated-access.ts`).
- Guard every state-changing HTTP route with `guardMutation` or `readMutation` (`lib/app-http.ts`), and build responses with `htmlResponse` or `jsonResponse` so CSP, `Cache-Control: no-store`, and security headers stay intact.
- Open root-trusted files without following symlinks (`lib/trusted-file.ts`, `lib/no-follow.ts`), write files atomically (`lib/atomic-write.ts`), edit Nginx vhosts through `lib/nginx-transaction.ts`, and invoke commands with argument arrays (`lib/command.ts`), never a shell string.
- See [SECURITY.md](SECURITY.md) and [docs/decisions/security.md](docs/decisions/security.md) for root locks, step-up 2FA, and delegated access details.

### UI patterns

Follow the Shared interface and Setup checklist sections in [docs/decisions/platform.md](docs/decisions/platform.md):

- Replace unconfigured multi-card pages with a focused first-run card until the required connection or setup exists.
- Omit host-specific cloud vendor cards (such as Hetzner or netcup) when the server is not on that host and has no saved credential.
- Split multi-concern pages with `sectionShellHtml` (`.section-shell` in `lib/app-ui.ts`) instead of stacking every tool into one vertical scroll.
- Query DOM elements through `CLP_ROOT` rather than `document` in scripts that can run inside a shadow-embedded site tab (`lib/shadow-embed.ts`).
- When changing UI, capture and visually inspect unconfigured, mid-setup, narrow (for example `SIZE=390,844`), and dark (`?dark`) views with `bun run preview:shot`.
- Add an entry to `changed` in `addon.ts` (tagged with the stable release version such as `2.2.0`, never an `-rc`) only when operators must know about a change, such as a new default, a moved setting, or a new effect on sites.

## Tests

- **Unit and contract tests (`tests/test-*.test.ts`)** run via `bun run test`. Key repository-wide checks include:
  - `tests/test-addon-catalog.test.ts`: catalog invariants, derived paths, release-version format, and one-way import boundaries.
  - `tests/test-gateway-verbs.test.ts`: verifies every `action.ts` dispatches the exact verb set declared in its `verbs.ts`.
  - `tests/test-web-verbs.test.ts`: snapshots every web-reachable verb and non-admin route in `tests/__snapshots__/test-web-verbs.test.ts.snap` so access changes appear in review.
  - `tests/test-browser-assets.test.ts`: verifies CSS `@import` inlining, Twig safety, and preserved top-level script function names.
- **`tests/timings.json`** records per-file run durations for `bun test --timings=tests/timings.json` so parallel workers schedule the slowest test files first.
- **Integration scripts (`tests/integration/integration-*.ts`)** are excluded from `bun run test` because they need Docker, systemd, or a real CloudPanel host. Check the comment at the top of each script for prerequisites and run it directly with `bun tests/integration/<script>.ts`.

## Pull request checklist

- Target the `dev` branch (`main` is reserved for tagged releases).
- `bun run typecheck` passes with 0 errors.
- `bun run test` passes with 0 failures, and any change to `tests/__snapshots__/test-web-verbs.test.ts.snap` is intentional.
- `bun run lint:install` passes if `install.sh` changed.
- UI changes were inspected with `bun run preview:shot` in unconfigured, mid-setup, narrow, and dark views.
- Affected docs (`docs/decisions/*.md`, operator guides, `README.md`, and `clp-addons help` if CLI commands changed) are updated in the same PR.
- `addon.ts` `changed` entries (using the stable release version) are added only for operator-facing changes.
