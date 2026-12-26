# Contributing

Pull requests target `dev`, which deploys to the staging panel; `main` is tagged releases.

## Setup

Install the Bun version named in `package.json` (`packageManager`) and ShellCheck if you edit `install.sh`.

```bash
bun install
bun run typecheck                 # not tsc: covers tools/, worker/, and tests/
bun run test                      # one file: bun run test ./tests/<file>
bun run preview:ui                # every page, sample data, http://127.0.0.1:4100/addons/
bun run preview:shot /addons/<name>/   # PNGs in /tmp/clp-addons-ui; quote ?dark or ?setup where supported
bun run build
bun run build:dev                 # fast non-AOT binary in dist/dev/ for VM iteration
bun run smoke:binary              # trim blockers, binary modules, and runtime probes
bun run sizes                     # binary, download and page sizes against their limits
```

## Testing on a CloudPanel VM

Use `bun run deploy:dev` to build and deploy directly to your own CloudPanel test VM (x64 or arm64).
It detects the VM architecture via `uname -m`, builds a fast non-AOT binary under `dist/dev/`, and either runs `install --local` on a fresh VM or performs an atomic binary swap with rollback on an existing install.

```bash
bun run deploy:dev -- --host=root@<vm>                    # uses ~/.ssh/config or ssh-agent
bun run deploy:dev -- --host=root@<vm> --key=~/.ssh/id_ed25519
bun run deploy:dev -- --host=root@<vm> --addons=smtp,maintenance   # fresh VM: enable addons
bun run deploy:dev -- --host=root@<vm> --no-repair        # skip repair when only UI/action code changed
bun run deploy:dev -- --host=root@<vm> --aot              # full trimmed AOT binary (matching Linux host only)
bun run deploy:dev -- --local                             # run directly as root in a checkout on the VM
```

You can also set `DEV_HOST`, `DEV_KEY`, and `DEV_KNOWN_HOSTS` in your environment instead of passing `--host`, `--key`, and `--known-hosts`.

Notes for VM testing:

- **Skip repair only for binary-only edits.** `--no-repair` restarts the gateway and manager without running `clp-addons repair`. Changes to injected Twig templates, Nginx config, or systemd units require a normal `deploy:dev` run or `clp-addons repair`.
- **Avoid editing CloudPanel Twig files by hand.** `clp-addons-anchor.path` watches CloudPanel templates and holds future patches if a file changes outside `clp-addons`. If you did edit a watched file, restore the package version or run `clp-addons repair --rebaseline`.
- **Fresh installs lock System Tweaks.** A first install locks `system-tweaks` so the panel cannot switch protections off. Run `clp-addons unlock system-tweaks` on the VM if you need to test toggling protections off from the UI.
- **Revert to a released version.** Run `clp-addons update --version=vX.Y.Z` on the VM to replace your dev build with a published release. If `resource-limits` is enabled, choose `v2.1.0-rc.1` or newer, or run `clp-addons disable resource-limits` first before downgrading to an older release.
- **Wipe all addon state.** Disable every enabled addon (`clp-addons disable <addon>`), run `clp-addons self-uninstall --yes`, and remove `/etc/clp-addons` and `/var/lib/clp-addons` only after uninstall succeeds.

## Layout

| Path | What |
| --- | --- |
| `cli/` | CLI commands and the root gateway (`cli/auth-action.ts`) |
| `manager/` | Unprivileged web manager (`clp-addons serve`) |
| `addons/<name>/` | One addon, registered in `addons/catalog.ts` |
| `lib/` | Shared helpers |
| `tools/`, `tests/`, `worker/`, `docs/` | Dev scripts, tests, the `clp.7he.dev` Worker, docs |

Imports point one way (`cli/` to `manager/` to `addons/` to `lib/`), enforced by test. See [Where code lives](docs/decisions/platform.md#where-code-lives).

## Root and unprivileged

The web manager runs as the unprivileged `clp-addons` account and validates CloudPanel sessions through the gateway's `auth` call. Host changes run as root verbs: the manager calls `/run/clp-addons/auth.sock`, and the root gateway checks the peer process (`SO_PEERCRED`), `ADDON_VERBS` (`lib/gateway-protocol.ts`), and (for `own-account`, `delegated-*`, `stepUp`, and `duplex` verbs) the caller's session before running `clp-addons action <addon> <verb>`. Root actions re-check every argument and site ownership themselves. See [Security](docs/decisions/security.md).

## An addon

- `addon.ts`: `defineAddon(...)` declaration (fields and root vs unprivileged contexts documented in `lib/addon-definition.ts`)
- `verbs.ts`: verb allowlist, web access rules, and `<Name>VerbResults` type map; zero runtime imports
- `action.ts`: root-side handler for those verbs, using `requireRoot`, `parseActionFlags`, and `createVerbEmitter`
- `app/`: manager routes (`createAddonApp`) and views (`createAddonChrome`), with `views.css` and `views.client.js` beside them
- `inject/`, `setup.ts`: optional CloudPanel template snippets and Setup checks

To add an addon, scaffold a starter with `bun run new:addon <name>` (pass `--kind=site` for a delegatable per-site addon) or follow `addons/smtp/` (server-wide) and `addons/maintenance/` (per-site). An addon is administrator-only until you say otherwise: [Who can use it, and where it shows](docs/addon-api.md#who-can-use-it-and-where-it-shows) covers permissions, site tabs and every other place it can appear. The rest of the [Addon API reference](docs/addon-api.md) covers helpers, hook execution contexts, and the wiring checklist.

Register the addon in `addons/catalog.ts`, `ADDON_VERBS` (`lib/gateway-protocol.ts`), `cli/addon-dispatch.ts`, and, for a site addon, `lib/delegated-addons.ts`, add sample fixtures to `tools/preview-ui.ts`, and add `docs/decisions/<name>.md` indexed in `docs/DECISIONS.md`. Failing tests name anything else that is missing.

If you change who can call a verb or route, run `bun run test ./tests/test-web-verbs.test.ts --update-snapshots` and review the snapshot diff.

## Before opening a PR

- `bun run typecheck`, `bun run test`, `bun run build`, `bun run smoke:binary`, and `bun run sizes` pass (`bun run lint:install` if `install.sh` changed)
- UI changes: inspect unconfigured, mid-setup, narrow, and dark views
- Docs and `clp-addons help` updated in the same change
- Follow the security, layout, and `changed` notice rules in [AGENTS.md](AGENTS.md)
