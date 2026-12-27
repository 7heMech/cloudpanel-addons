# Addon API reference

This guide describes the TypeScript helpers and security rules for building an addon under `addons/<name>/`.
For architecture rationale, see [Platform integration](decisions/platform.md) and [Security](decisions/security.md).

## Quick start

Generate a starter addon with `bun run new:addon`:

```bash
bun run new:addon my-addon                     # server-wide admin addon
bun run new:addon my-site-tool --kind=site     # delegatable per-site addon
bun run new:addon my-addon --dry-run           # preview planned files without writing
```

The scaffolder creates `addons/<name>/` with `addon.ts`, `verbs.ts`, `action.ts`, and `app/{service.ts,views.ts,views.css,index.ts}`, plus `inject/targets.ts` for a site addon.
It never edits shared registry files on its own. Wire the new addon in four places:

1. `addons/catalog.ts`: import `<NAME>_ADDON` and add `"<name>": specOf(<NAME>_ADDON)` to `ADDONS` in catalog order (server and panel addons first, site tools after; enforced by `tests/test-addon-catalog.test.ts`).
2. `lib/gateway-protocol.ts`: import `<NAME>_VERBS` and add `<name>` to `ADDON_VERBS`.
3. `cli/addon-dispatch.ts`: add `<name>` to `CLI_ADDON_NAMES` and `CLI_ACTION_LOADERS` (and `CLI_COMMAND_SPECS` if the addon declares top-level CLI commands).
4. `tools/preview-ui.ts`: add sample fixtures and routes for `/addons/<name>/` so `bun run preview:ui` and `bun run preview:shot` render the addon.

A site addon has a fifth: paste the entry `new:addon` prints into the table in `lib/delegated-addons.ts`. See [Who can use it, and where it shows](#who-can-use-it-and-where-it-shows).

Before opening a pull request:

- Add `docs/decisions/<name>.md` and list it in `docs/DECISIONS.md`.
- Update the gateway access snapshot with `bun run test ./tests/test-web-verbs.test.ts --update-snapshots` and inspect the diff.
- Run `bun run typecheck`, `bun run test`, and `bun run preview:shot /addons/<name>/`.

## Who can use it, and where it shows

An addon is administrator-only unless you open it up. Two gates must both agree: the manager lets the request in, and root allows the verb.

### Letting non-administrators in

| You want | Declare |
| --- | --- |
| Administrators only | Nothing. |
| Site Managers or Users an administrator grants Read or Site Write | An entry in `DELEGATED_ADDONS` (`lib/delegated-addons.ts`) |
| Every signed-in panel user, on one route | That route in `selfScopedRoutes` |
| A caller with no session, such as a webhook | `preGate` |

The `DELEGATED_ADDONS` entry is the only place delegation is declared. The Access page, the gateway, root, and the site tab all read it:

| Field | Effect |
| --- | --- |
| `title`, `summary`, `readActions`, `writeActions`, `scopeNote`, `userNote` | Words on the Access page |
| `siteManagerOnly` | CloudPanel Users can never be granted it, and never receive its tab |
| `siteManagerDefault` | What Site Managers hold until an administrator saves a level for it; Off when unset |
| `siteTab` | A tab in CloudPanel's site pages, optionally only for some `siteTypes` |
| `previewable` | Offered in the Access page's preview; the type check then asks for its renderer in `manager/access-preview.ts` |

Never add a server-wide addon to it.

### Choosing a verb's `web` level

| `web` | Who may call it | Example |
| --- | --- | --- |
| `admin` | Administrators | `smtp` `list` |
| `delegated-read` | Also accounts with Read or Site Write | `git` `status` |
| `delegated-write` | Also accounts with Site Write | `dns` `site-sync` |
| `site-manager` | Administrators and Site Managers, with no grant | `wp-tools` `new-site` |
| `panel-user` | Any signed-in account; the route passes `--as-user` and root holds it to its own sites | `dns` `site-status` |
| `own-account` | Any signed-in account, about itself; the gateway reads whose from the session | `manager` `my-access` |
| `pre-gate` | Before sign-in, on a credential root checks | `git` webhook delivery |
| `false` | Only the CLI, timers and watchers; say `why` | `smtp` `reconcile` |

Pick the narrowest. A level says who may ask, never which site: a delegated verb's action still calls `authorizeDelegatedAction()`.

### Where it can appear

| Place | How |
| --- | --- |
| Addons page | Every addon in `addons/catalog.ts`, for administrators |
| `/addons/<name>/` | `handler`, built with `createAddonApp()` or `createSiteAddonApp()` |
| Tab in a site's pages | `siteTab`, and `siteTabTarget("<name>")` in `targets` |
| Elsewhere in CloudPanel, such as a row in Sites or a card in site settings | An `AddonTarget` in `targets`, on a template and anchor from `lib/panel-anchors.ts` |
| A guide in Setup, and Action needed there | `setup`, with the step's id in a guide in `manager/setup-guides.ts`, and `actionNeeded` |
| A window of its own | `renderToolWindow()` (`lib/app-ui.ts`), as Terminal does |

A link in a Sites row takes a class from `lib/row-actions.ts` and sits beside CloudPanel's own actions, never in place of them. Anything injected for a non-administrator starts hidden until `GET /addons/api/my-access` confirms the grant; `siteTabTarget()` does this for the tab.

## Declaring an addon with `defineAddon()`

Every `addons/<name>/addon.ts` exports its definition through `defineAddon()` from `lib/addon-definition.ts`.
`defineAddon()` returns the object unchanged at runtime while checking every field, including excess or misspelled properties.
Config (`/etc/clp-addons/<name>.conf`) and state (`/var/lib/clp-addons/<name>`) paths come from `name` automatically.

If enabling changes the server before anyone sets anything up, say what changes in `enabling`: a few short, plain sentences.
The Addons page asks with them and `clp-addons enable` prints them. Leave the field out when nothing changes, and the addon is enabled without a dialog.
An addon with `activate`, `repair`, `panelBlock` or `requiresUnits` must declare it, or be listed with a reason in `tests/test-addon-catalog.test.ts`.

Say in `disabling` what stays on the server, stops or changes back, and how to remove what stays first. The same test requires it of every addon.
What a hook could not do goes through `log.warn`, `log.err` or `diagnostic("[<name>] WARN: …\n")`: the Addons page shows those lines after the job.

Reference addons:

- Server-wide admin addon (`defineAddon`, typed verb contracts, `createAddonApp`): `addons/smtp/` and `addons/redirects/`
- Delegatable per-site addon (`defineAddon`, typed verb contracts, `authorizeDelegatedAction`): `addons/maintenance/`

### Hook execution contexts

The web manager runs as the unprivileged `clp-addons` service account. All host mutations run as root via the CLI, systemd units, or the root gateway (`/run/clp-addons/auth.sock`).

| Field | Runs as | When it runs |
| --- | --- | --- |
| `handler` | Unprivileged (`clp-addons`) | Every request under `/addons/<name>` that passes the manager gate |
| `preGate` | Unprivileged (`clp-addons`) | Requests under `preGate.prefix` before the session gate; may call only `pre-gate` verbs |
| `action` | Root | `clp-addons action <name> <verb>` from the CLI or root gateway |
| `activate` | Root | After enable writes `/etc/clp-addons/<name>.conf` |
| `deactivate` | Root | Before disable removes `/etc/clp-addons/<name>.conf` |
| `withdraw` | Root | Disable hook that holds addon locks around `removeConfig()` |
| `withdrawn` | Root | After disable removes `/etc/clp-addons/<name>.conf` |
| `repair` | Root | `clp-addons repair` and its 15-minute timer (keep short; queue slow passes with `queueAddonPass()`) |
| `newSites` | Root | Seconds after CloudPanel writes a new site vhost (`clp-addons-new-sites.path`) |
| `certificates` | Root | When CloudPanel writes or renews a certificate (`clp-addons-certificates.path`) |
| `firewall` | Root | After CloudPanel rebuilds ufw rules (`clp-addons-firewall.path`) |
| `anchors` | Root | `clp-addons repair --anchors-only` when CloudPanel rewrites a watched file |
| `panelBlock` | Root | Marked block in a CloudPanel-owned file reconciled on install, update, repair, toggles, and uninstall |
| `setup`, `actionNeeded` | Root | Evaluated when an administrator opens addon pages; reads local state, or bounds and keeps what it looks up |
| `conffiles` | Root | Released before unattended dpkg upgrades by `clp-addons apt-hook pre` |
| `commands` | Root when `root: true` | Top-level `clp-addons <command>` invocations; list operator commands in `usage` |

## Typed verb contracts

Each addon declares its privileged verbs once in `addons/<name>/verbs.ts` alongside a `<Name>VerbResults` interface mapping every verb to its reply `data` type.

```ts
// addons/smtp/verbs.ts
import type { SmtpState, SmtpTestResult } from "./action";

export const SMTP_VERBS = {
  list: { web: "admin" },
  test: { web: "admin" },
  reconcile: { web: false, why: "run by repair and on enable" },
} as const;

export interface SmtpVerbResults extends Record<keyof typeof SMTP_VERBS, unknown> {
  list: SmtpState;
  test: SmtpTestResult;
  reconcile: { repaired: number; joined: number };
}
```

Keep `verbs.ts` free of runtime imports. Only `import type` statements and type declarations are allowed, because `lib/gateway-protocol.ts` imports every `verbs.ts` into the root gateway.

### Checking root replies in `action.ts`

Bind a zero-overhead emitter with `createVerbEmitter()` from `lib/action.ts`.
Use `reply.result(verb, data)` inside `replyToAction()` (so direct unit tests of `execute*Action()` receive the typed data), or `reply.emit(verb, data)` to write stdout immediately and return `REPLIED`.

```ts
const reply = createVerbEmitter<SmtpVerbResults>();

if (verb === "list") return reply.result("list", stateOf(paths, policy, siteSet));
if (verb === "test") return reply.result("test", sendTest(paths, policy, sites, body, run, waitMs));
```

Prefer `createVerbEmitter<SmtpVerbResults>()` so verb names are inferred from the first argument. For a one-off call, `emitVerbOk` requires both type parameters explicitly: `emitVerbOk<SmtpVerbResults, "list">("list", state)`.

### Calling verbs from `app/service.ts`

Pass the addon name and result map to `createAddonAction()` from `lib/gateway-client.ts`.
TypeScript autocompletes web-reachable verb names, rejects root-only (`web: false`) and undeclared verbs, and infers `Promise<ActionResult<Results[V]>>` without manual `<T>` arguments on each call.

```ts
const run = createAddonAction<"smtp", SmtpVerbResults>("smtp", {
  defaultTimeout: 30_000,
});

export const smtpService = {
  state: () => run("list"),
  test: (body: unknown) => run("test", [], JSON.stringify(body)),
};
```

Existing services that omit the second type argument keep working with explicit per-call `run<MyType>("verb")` annotations.

## Routes and UI

### `createAddonApp()`

Use `createAddonApp()` from `lib/app-http.ts` to build a standard `AddonHandler` from declarative route tables:

```ts
export const handle = createAddonApp({
  page: {
    title: "SMTP Relay",
    layout,
    admin: true,
    render: async () => dashboardView(unwrapAction(await smtpService.state(), "SMTP state is unavailable")),
  },
  get: {
    "/api/session": () => jsonResponse({ ok: true }, { csrf: newCsrfToken() }),
  },
  post: {
    "/api/test": {
      maxBodyBytes: 256 * 1024,
      handle: async (_ctx, body) => actionReply(await smtpService.test(body)),
    },
    "/api/set-default": {
      body: false,
      handle: async () => actionReply(await smtpService.setDefault({})),
    },
  },
  fallback: async (ctx) => {
    // Handle dynamic paths, SSE streams, binary uploads, or PUT/DELETE here.
    // createAddonApp() runs guardMutation(req) before fallback on any non-GET/HEAD request.
    return null; // Returns 404 JSON.
  },
});
```

Key behaviors of `createAddonApp()`:

- `page` handles `GET /` through `addonPageResponse()`, sets security headers and a fresh CSRF cookie, and renders a 500 error card when `render`, `admin`, or `headers` throws (failing closed with `admin: false` if `admin` throws). `page.admin` is required (boolean or `(ctx) => boolean`) and never defaults to `true`.
- `get` dispatches exact static `GET` paths with `Object.hasOwn()` lookup.
- `post` runs `guardMutation(req)` (same-origin `Origin`/`Host` check and double-submit CSRF verification) and bounded `readBody(req, maxBodyBytes)` before calling the handler. Set `{ body: false, handle }` for `POST` routes that take an empty body.
- `fallback` handles dynamic paths, SSE streams, binary uploads, or non-`GET`/`POST` methods. `createAddonApp()` automatically runs `guardMutation(req)` before invoking `fallback` on any non-`GET`/`HEAD` request; unauthenticated credential-checked webhooks belong in `AddonDefinition.preGate`. Returning `null` (or omitting `fallback`) answers with HTTP 404 JSON.
- Every route receives an `AddonRequestContext` (`{ req, path, method, url, auth, updateNotice, server }`).

### `createSiteAddonApp()`

For an addon with a site tab, `createSiteAddonApp()` from `lib/site-pages.ts` takes `pages` in place of `page` and the same `get`, `post` and `fallback`. It serves the administrator's overview at `GET /`, one site at `GET /?domain=` (redirecting into CloudPanel's site page unless `?embed=0`), and `GET /fragment` for the embed loader:

```ts
export const handle = createSiteAddonApp({
  pages: {
    addon: "my-site-tool",
    title: "My Site Tool",
    layout,
    fragment,
    overview: async () => fleetView(await service.fleet()),
    site: async (domain, { canWrite }) => {
      const { state, context } = await service.site(domain);
      return { title: `My Site Tool: ${domain}`, content: siteView(state, { canWrite }), context };
    },
  },
});
```

A handler with its own routing, such as `addons/git/`, calls `createSitePages()` first and carries on when it returns `null`.

### `createAddonChrome()`

Bind an addon's mount path, CSS, and client script once in `app/views.ts` using `createAddonChrome()` from `lib/app-ui.ts`:

```ts
import STYLE from "./views.css" with { type: "text" };
import CLIENT from "./views.client.js" with { type: "text" };
import { createAddonChrome } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";

export const { layout, fragment } = createAddonChrome(
  { base: mountPath("maintenance"), css: STYLE, script: CLIENT },
  "maintenance", // active site tab slug, for site-scoped addons
);
```

`layout(title, content, { notice, admin, site })` renders the full CloudPanel-styled page.
`fragment(title, content)` returns a shadow-DOM embed payload for tabs injected into CloudPanel's `/site/<domain>/` pages.
Follow the shared layout rules in `docs/decisions/platform.md`: show a focused first-run card when unconfigured, omit absent vendor cards, and use `.section-shell` tabs for multi-concern pages.

## Root actions and security invariants

Every root `action.ts` must obey these rules:

1. **Require root first.** Call `requireRoot("<name>", options.rootUid)` before parsing flags or touching disk.
2. **Parse flags strictly.** Call `parseActionFlags(argv.slice(1), { values, booleans })`. It rejects unknown arguments, space-separated values starting with `--`, and space-form identity flags (`--as-user`, `--access-level`, `--preview-user`, `--panel-user`).
3. **Re-check delegated access in root.** For addons in `DELEGATED_ADDONS`, validate gateway flags with `parseDelegatedFlags()` and call `authorizeDelegatedAction()`. Root re-reads CloudPanel's SQLite database for active status, role, and `panelUserSites`, and verifies root-owned `/var/lib/clp-addons/manager/access.json`.
4. **Never expose global controls to non-admins.** Server-wide addons, API credentials, shared DNS profiles, whole-zone Cloudflare or WAF settings, and any site outside `panelUserSites` stay strictly admin-only and enforced server-side.
5. **Check auth context in handlers.** Call `authContext(ctx.auth)` in delegated or self-scoped handlers. It fails closed when `auth` is `null` and never defaults to administrator privileges.
6. **Keep imports one-way.** `tests/test-addon-catalog.test.ts` enforces `cli/` to `manager/` to `addons/` to `lib/`. `lib/` imports only `lib/` and the zero-runtime-import `verbs.ts` files.
7. **Match dispatched verbs to `verbs.ts`.** `tests/test-gateway-verbs.test.ts` verifies that every `action.ts` dispatches the exact set of verbs declared in `verbs.ts`.
8. **Review access snapshot diffs.** Any change to web-reachable verbs, `DELEGATED_ADDONS`, `selfScopedRoutes`, or `preGate` changes `tests/__snapshots__/test-web-verbs.test.ts.snap`. Update it with `bun run test ./tests/test-web-verbs.test.ts --update-snapshots` and review every changed line.
