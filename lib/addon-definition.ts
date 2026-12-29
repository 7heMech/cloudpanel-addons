import type { Server } from "bun";
import type { AddonTarget } from "./addon-target";
import type { RequestAuth } from "./app-http";
import type { PanelHold } from "./panel-holds";
import type { UpdateNotice } from "./update-ui";

/**
 * Request context passed to declarative route handlers created by `createAddonApp()`.
 * Every route handler runs in the unprivileged `clp-addons` manager process.
 */
export interface AddonRequestContext {
  req: Request;
  /** Path relative to `/addons/<name>`, normalized with no trailing slash except `/`. */
  path: string;
  method: string;
  url: URL;
  /** Authenticated panel user, or `null` when absent. Non-admin routes receive `accessLevel`. */
  auth: RequestAuth | null;
  /** Pending CloudPanel Addons release notice for administrator pages, or `null`. */
  updateNotice: UpdateNotice | null;
  /** Bun server instance behind the manager Unix socket, or `null` in unit tests. */
  server: Server<unknown> | null;
}

/**
 * Unprivileged HTTP request handler for an addon mounted at `/addons/<name>`.
 * Runs as the `clp-addons` service user inside `clp-addons serve`, never as root.
 * Perform privileged host work through `createAddonAction()` or `callGatewayAction()`.
 */
export type AddonHandler = (
  req: Request,
  path: string,
  updateNotice?: UpdateNotice | null,
  server?: Server<unknown> | null,
  /** The session behind the request, for routes a non-admin reaches. */
  auth?: RequestAuth | null,
) => Promise<Response>;

export interface AddonHook {
  /** How it is named when it reports or fails. */
  label: string;
  /** Returns a line worth printing, or null when there was nothing to do. */
  run: (options?: Record<string, unknown>) => string | null | Promise<string | null>;
}

interface AddonNewSites extends AddonHook {
  /**
   * Run on every wake of the new-site watcher for an hour after the sites last
   * changed: queues what a new site's latest step of creation allows, and says
   * whether one still waits for a later step. While one does, the watcher
   * keeps waking on panel writes.
   */
  resumePending?: (options?: Record<string, unknown>) => Promise<{ waiting: boolean; line: string | null }>;
}

interface AddonCommand {
  /** Its line in `clp-addons help`, after `clp-addons `; none for a command only systemd, Postfix or the gateway runs. */
  usage?: string;
  /** Refused to anyone but root, before anything else is checked. */
  root?: true;
  /** Refused while the addon is disabled. */
  enabledOnly?: true;
  run: (argv: string[]) => number | void | Promise<number | void>;
}

/** An edit the addon makes to a dpkg conffile, which an unattended upgrade must find as the package left it. */
export interface ConffileEdit {
  path: string;
  /** Text only this project's edits leave in the file; any one of them marks it edited. */
  marker: string | readonly string[];
  /** Restores the package text without a reload; whether it wrote anything. */
  release: () => boolean;
}

/**
 * A marked block an addon keeps in a file CloudPanel owns: put in while the
 * addon is enabled and taken out when it is not, by install, update, repair,
 * the toggles and self-uninstall.
 */
interface PanelBlock {
  /** Its row in `clp-addons status`. */
  label: string;
  /** False when it could not be put right, having said why. `accept` is `repair --rebaseline`. */
  reconcile: (enabled: boolean, quiet: boolean, accept?: boolean) => boolean;
  /** What `clp-addons status` says of it while the addon is enabled, and what is held if its file changed under it. */
  inspect: () => { ok: boolean; text: string; hold?: PanelHold };
}

export interface SetupCheck {
  state: "done" | "todo" | "na";
  /** One line: what was found, or what is missing. */
  reason: string;
  /** Lists a `hostSpecific` step although it answers `na`: the host is right, but the server does not use what it is for. */
  listed?: true;
  /** Optional destination override when the check routes elsewhere, such as /admin/settings without Cloudflare. */
  href?: string;
  /** The button's words when `href` is another addon's page. */
  linkLabel?: string;
}

/** A step Setup checks; `manager/setup-guides.ts` names the guides that list it, and an administrator may skip any. */
export interface SetupStep {
  /** Unique across addons; a skip is remembered by it. */
  id: string;
  title: string;
  /** The page, and card, that sets it up. */
  href: string;
  /** One short sentence explaining why this step matters, shown on the Setup page. */
  why?: string;
  /** Step ids that must be done before this step can run; unmet ones lock it inline behind its prerequisite. */
  requires?: string[];
  /** Omit from Setup when the check answers `na` without `listed`, for host-specific cloud vendors such as Hetzner or netcup. */
  hostSpecific?: true;
  /**
   * Run as root on every addon page an administrator opens, so it reads local
   * state only, or bounds and keeps what it looks up, as Firewall's
   * `site-dns.ts` does; `options.fresh` is true while Setup itself is open.
   * To do means the step lacks something it needs, such as a
   * permission a newer release needs, which can put a done step back to to do;
   * something merely optional belongs on the addon's page, never here.
   */
  check: (options?: Record<string, unknown>) => SetupCheck | Promise<SetupCheck>;
  /** Also checked while the addon is off, for a step that can be done without it; `na` when only not applying counts then. */
  whileOff?: true | "na";
}

/** Something an administrator must fix now, such as a token missing a permission a release needs. */
export interface ActionNeeded {
  title: string;
  /** One line: what is wrong and what it stops. */
  reason: string;
  /** The page, and card, that fixes it; none when only a root shell can. */
  href?: string;
  /** The button's words when Fix would not say what it opens, such as a guide. */
  label?: string;
  /** `href` edits a token at Cloudflare, so Setup has every token read again when the administrator comes back. */
  cloudflareToken?: true;
}

/**
 * A check that raises Action needed in Setup: never skipped, shown whether or
 * not the administrator started a guide, and gone once fixed.
 */
export interface ActionNeededCheck {
  /** Unique across addons. */
  id: string;
  /** For a check that answers with bare reasons: their title, "Action needed" if unset. */
  title?: string;
  /** For bare reasons: the page that fixes them, the addon's own if unset. */
  href?: string;
  /** Run as root with the steps, so it reads local state only; empty while nothing is needed. */
  check: (options?: Record<string, unknown>) => (ActionNeeded | string)[] | Promise<(ActionNeeded | string)[]>;
}

/**
 * Static declaration for one addon compiled into `clp-addons`.
 * Config (`/etc/clp-addons/<name>.conf`) and state (`/var/lib/clp-addons/<name>`)
 * paths come from `name` rather than fields on this object.
 *
 * Execution context boundary:
 * - Unprivileged (`clp-addons` user inside `clp-addons serve`): `handler`, `preGate.handle`.
 * - Root (CLI, systemd units, and the root gateway): `action`, `activate`, `deactivate`,
 *   `withdraw`, `withdrawn`, `repair`, `newSites`, `certificates`, `firewall`, `anchors`,
 *   `panelBlock`, `setup`, `actionNeeded`, `conffiles`, `phpGuardOff`, and `commands` with `root: true`.
 */
export interface AddonDefinition {
  /** Kebab-case addon slug used in `/addons/<name>`, `/etc/clp-addons/<name>.conf`, and `/var/lib/clp-addons/<name>`. */
  name: string;
  /** Human-readable addon name shown on the Addons page and in CLI output. */
  title: string;
  /** One-sentence summary shown on the Addons page. */
  description: string;
  /** Operator guide path in this repository (such as `"docs/smtp-relay.md"`) or an external URL. */
  docs?: string;
  /** systemd units this addon cannot work without, such as `["postfix"]` or `["docker"]`. Checked as root before enable. */
  requiresUnits?: string[];
  /** Stable release the addon first ships in (such as `"2.5.0"`, never an rc). Marks the addon New from that release's first rc. */
  added?: string;
  /** Marks the addon Recommended on the Addons page while it is off. */
  recommended?: true;
  /** Operator-facing release notices tagged with the stable release they ship in (never an rc). Omit layout or speed tweaks. */
  changed?: { in: string; note: string }[];
  /**
   * What enabling changes on the server at once, before anyone sets anything
   * up: a few short, plain sentences, shown before the Addons page enables it and
   * printed by `clp-addons enable`. Leave out for an addon that changes nothing
   * until it is set up, which is then enabled without asking. A missing unit in
   * `requiresUnits`, access Site Managers start with and root's lock are added
   * by `lib/addon-changes.ts`.
   */
  enabling?: string[];
  /**
   * What disabling leaves on the server, stops or sets back, each with how to
   * remove it first: short plain sentences, shown before the Addons page
   * disables it and printed by `clp-addons disable`. That its settings are kept
   * and its additions to CloudPanel's pages are removed is said for every
   * addon; leave out when that is all.
   */
  disabling?: string[];
  /** CloudPanel Twig template snippets reconciled as root by install, update, repair, and toggles. Pass `[]` when the addon injects no templates. */
  targets: AddonTarget[];
  /**
   * Unprivileged HTTP handler mounted at `/addons/<name>` inside `clp-addons serve`.
   * Runs as the `clp-addons` service user behind the administrator gate unless the
   * addon is in `DELEGATED_ADDONS` or the route in `selfScopedRoutes`. Build standard handlers
   * with `createAddonApp()`.
   */
  handler?: AddonHandler;
  /**
   * Root entrypoint for `clp-addons action <name> <verb> [args...]`.
   * Runs as root via the CLI or the root gateway (`/run/clp-addons/auth.sock`).
   * Must call `requireRoot()`, validate every argument, enforce site ownership for
   * delegated callers, and dispatch exactly the verbs declared in `verbs.ts`.
   */
  action?: (argv: string[], options?: Record<string, unknown>) => Promise<number> | number;
  /**
   * Root check reporting whether the operator turned off the platform PHP
   * upload-progress guard in this addon. Runs as root during repair and toggles.
   */
  phpGuardOff?: () => boolean;
  /** Permissions for `/var/lib/clp-addons/<name>`, defaulting to `0o750`. Override only when another account such as Nginx must traverse it. */
  stateDirMode?: number;
  /**
   * Root hook run before disabling removes `/etc/clp-addons/<name>.conf`.
   * Withdraws changes outside `/var/lib/clp-addons/<name>` while the addon's
   * config still exists. Keep addon state intact so re-enabling can restore it.
   */
  deactivate?: () => void;
  /**
   * Root hook run after disabling removes `/etc/clp-addons/<name>.conf`.
   * Stops remaining background processes or transient units once no new work
   * for the addon can start.
   */
  withdrawn?: () => void;
  /**
   * Root hook run after enabling writes `/etc/clp-addons/<name>.conf`.
   * Reapplies kept state outside the state directory. `wasEnabled` is `true`
   * when the addon was already enabled (such as on an installer re-run).
   */
  activate?: (wasEnabled: boolean) => void;
  /**
   * Unprivileged routes under `/addons/<name>`, written as `"METHOD /path"`,
   * that any signed-in CloudPanel user can reach. Each handler must scope its
   * own response and call only verbs declared `panel-user`, `site-manager`, or
   * `own-account` in `verbs.ts`.
   */
  selfScopedRoutes?: string[];
  /**
   * Unprivileged route prefix (relative to `/addons`) evaluated before the
   * CloudPanel session gate on a credential that root verifies (such as a
   * webhook token or WebAuthn signature). `handle` returns `null` to pass the
   * request to the session gate, and may call only `pre-gate` verbs.
   */
  preGate?: { prefix: string; handle: (req: Request, path: string) => Promise<Response | null> };
  /**
   * Root upkeep hook run inside `clp-addons repair` and its 15-minute systemd timer.
   * Runs under repair's operation lock, so keep it short. Queue long network or
   * per-site passes with `queueAddonPass()` instead of blocking repair.
   */
  repair?: AddonHook;
  /**
   * Root hook triggered by `clp-addons-new-sites.path` seconds after CloudPanel
   * writes a new site's vhost. Implement `resumePending` when work waits for a
   * later CloudPanel installation step.
   */
  newSites?: AddonNewSites;
  /**
   * Root hook triggered by `clp-addons-certificates.path` when CloudPanel writes
   * or renews a site or panel certificate.
   */
  certificates?: AddonHook;
  /**
   * Root hook triggered by `clp-addons-firewall.path` after CloudPanel's Firewall
   * page rebuilds `/etc/ufw/user.rules` or `user6.rules`.
   */
  firewall?: AddonHook;
  /**
   * Root hooks run by `clp-addons repair --anchors-only` whenever
   * `clp-addons-anchor.path` detects that CloudPanel rewrote a watched file.
   * Each entry reports its own status line.
   */
  anchors?: AddonHook[];
  /**
   * Root reconciler for a marked block kept inside a CloudPanel-owned file
   * (outside Twig templates). Installed while enabled and removed while disabled
   * by install, update, repair, toggles, and self-uninstall.
   */
  panelBlock?: PanelBlock;
  /**
   * Root-evaluated steps of the guides on `/addons/setup`.
   * Checks run as root when an administrator opens addon pages, so every `check`
   * must read local state only and never make network calls.
   */
  setup?: SetupStep[];
  /**
   * Root-evaluated urgent findings shown as Action needed in Setup.
   * Never skippable, shown whether or not a guide was started, and cleared once fixed.
   * Must read local state only.
   */
  actionNeeded?: ActionNeededCheck[];
  /**
   * Root dpkg conffile edits that `clp-addons apt-hook pre` temporarily reverts
   * to the package version before an unattended upgrade runs.
   */
  conffiles?: ConffileEdit[];
  /**
   * Top-level CLI subcommands owned by this addon (`clp-addons <command>`).
   * Set `root: true` to reject non-root callers before `run` executes, and set
   * `usage` only for operator-facing commands listed in `clp-addons help`.
   */
  commands?: Record<string, AddonCommand>;
  /**
   * Root disable hook for addons that must hold their own locks while removing
   * site changes and deleting `/etc/clp-addons/<name>.conf`. Call `removeConfig()`
   * while holding those locks so queued work cannot start again after withdrawal.
   */
  withdraw?: (removeConfig: () => void) => void;
}

/**
 * Declares an addon definition with full excess-property checking.
 * Has zero runtime overhead and returns `definition` unchanged.
 *
 * @example
 * ```ts
 * export const MY_ADDON = defineAddon({
 *   name: "my-addon",
 *   title: "My Addon",
 *   description: "Manage a focused server setting from CloudPanel.",
 *   targets: [],
 *   handler: handle,
 *   action: runMyAddonAction,
 * });
 * ```
 */
export function defineAddon(definition: AddonDefinition): AddonDefinition {
  return definition;
}

export interface AddonSpec extends AddonDefinition {
  configFile: string;
  stateDir: string;
}

/** What the Addons page says is new about an addon until it is read. */
export interface AddonNews {
  kind: "new" | "changed";
  /** The notices the badge stands for, such as `dns@2.0.0` for New or `dns@2.5.0#1a2b3c4d` for one change; reading the badge reads them all. */
  keys: string[];
  /** What changed, newest first. */
  notes: string[];
}
