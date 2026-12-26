/**
 * CloudPanel installs `/usr/bin/clpctlWrapper` and a sudoers rule that lets
 * every local account run it as root. The wrapper runs clpctl as `clp`, who is
 * root-equivalent, and restricts a non-root, non-clp caller to four commands:
 * `db:export`, `db:import`, `system:permissions:reset` and
 * `varnish-cache:purge`. Those four still embed option values in shell strings
 * that clpctl builds, and a value with a `"`, `$`, backtick or `;` breaks out
 * and runs as root. A site's own Unix user is such a caller, so a hacked site
 * reaches root through it.
 *
 * `blockClpctlInjection`, on by default, replaces the wrapper with our own
 * (`clpctl-wrapper.sh`). It passes root and clp straight through to the saved
 * original, and for every other caller admits only `db:export`,
 * `system:permissions:reset` and `varnish-cache:purge`, with each option value
 * checked against an allowlist that holds no shell metacharacter. `db:import`
 * is refused, since clpctl runs its SQL as the database administrator.
 * Legitimate commands still reach CloudPanel's original wrapper unchanged, so
 * clpctl behaves exactly as before.
 *
 * The mitigation is pinned: it installs only over a wrapper whose bytes it was
 * built against. Anything else is left in place and surfaced, so a wrapper CloudPanel has changed is never replaced
 * with one that might break clpctl. The saved original restores it byte for byte.
 */
import { addonStateDir, ROOT_UID } from "../../lib/paths";
import { sha256 } from "../../lib/baseline";
import { readFileSync, rmSync } from "node:fs";
import { errorMessage } from "../../lib/errors";
import { writeFileAtomic } from "../../lib/atomic-write";
import { present, regularText, trustedText } from "../../lib/trusted-file";
import WRAPPER_SCRIPT from "./clpctl-wrapper.sh" with { type: "text" };
import { CLPCTL_GUARD_GATEWAY_TIMEOUT_MS } from "./limits";
import { tweak } from "./tweak";
import { badge, mismatchLine, statusLine, switchRow, unknown, type Status } from "./app/rows";
import { commandHtml } from "../../lib/notices";
import { esc } from "../../lib/app-http";

const DEFAULT_CLPCTL_GUARD_PATHS = {
  wrapper: "/usr/bin/clpctlWrapper",
  /** Where the original is kept; the script names this path too. */
  backup: `${addonStateDir("system-tweaks")}/clpctlWrapper.orig`,
  rootUid: ROOT_UID,
};

/**
 * SHA-256 of each CloudPanel wrapper this mitigation was built against. Its
 * bytes decide, not CloudPanel's version: ours hands site users' commands on to
 * it and lets through less than it does, so a newer clpctl behind the same
 * wrapper is no reason to leave the way to root open.
 */
export const KNOWN_ORIGINAL_SHA256 = new Set([
  // CloudPanel 2.5.4 on every distro (CloudPanel CLI 6.0.8), 750 bytes.
  "ade4459016c372d2ec40d4fa78af62ce661a0b6e1847320663b92fdffcf90551",
]);

export interface ClpctlGuardOptions {
  paths?: Partial<typeof DEFAULT_CLPCTL_GUARD_PATHS>;
  /** Extra hardened-wrapper hashes to treat as ours, for tests; unused in production. */
  shippedSha256?: Iterable<string>;
}

type WrapperKind =
  | "ours" // our hardened wrapper, over a saved known original
  | "known-original" // CloudPanel's own wrapper, one we know
  | "unknown" // some other wrapper: do not touch it
  | "missing"; // no wrapper file at all

export interface ClpctlGuardStatus {
  enabled: boolean;
  /** Our hardened wrapper is installed and its saved original is intact. */
  active: boolean;
  /** It is safe to install over what is there now. */
  applicable: boolean;
  wrapper: WrapperKind;
  /** Why it is not active or not applicable, for the page and repair. */
  reason?: string;
  /** Our wrapper is not there, but the original it saved still is. */
  leftover?: true;
}

interface Context {
  paths: typeof DEFAULT_CLPCTL_GUARD_PATHS;
  /** Every hardened-wrapper hash this build counts as ours. */
  ours: Set<string>;
}

function contextOf(options: ClpctlGuardOptions): Context {
  return {
    paths: { ...DEFAULT_CLPCTL_GUARD_PATHS, ...options.paths },
    ours: new Set([...SHIPPED_WRAPPER_SHA256, ...(options.shippedSha256 ?? [])]),
  };
}

const OUR_SHA256 = sha256(WRAPPER_SCRIPT);

/**
 * The SHA-256 of every hardened wrapper this addon has shipped. The one it ships
 * now is always in it; a release that changes `clpctl-wrapper.sh` adds the
 * previous `OUR_SHA256` value here. A wrapper whose hash is in this set is ours,
 * so an older one from an earlier release is recognised, upgraded to the current
 * script rather than classed as unknown, and never has its saved original
 * deleted out from under it.
 */
const PRIOR_SHIPPED_WRAPPER_SHA256: string[] = [
  // No hardened wrapper has shipped before the current one.
];
export const SHIPPED_WRAPPER_SHA256: ReadonlySet<string> = new Set<string>([...PRIOR_SHIPPED_WRAPPER_SHA256, OUR_SHA256]);

/** A regular file's bytes when only root may write it, else null; a failed read is null too. */
function trustedBytes(path: string, rootUid: number): string | null {
  try {
    return trustedText(path, rootUid);
  } catch {
    return null;
  }
}

function savedOriginalGood(ctx: Context): boolean {
  const bytes = trustedBytes(ctx.paths.backup, ctx.paths.rootUid);
  return bytes !== null && KNOWN_ORIGINAL_SHA256.has(sha256(bytes));
}

function classify(ctx: Context): WrapperKind {
  const bytes = trustedBytes(ctx.paths.wrapper, ctx.paths.rootUid);
  if (bytes === null) return regularText(ctx.paths.wrapper) === null ? "missing" : "unknown";
  if (ctx.ours.has(sha256(bytes))) return "ours";
  if (KNOWN_ORIGINAL_SHA256.has(sha256(bytes))) return "known-original";
  return "unknown";
}

export function clpctlGuardStatus(enabled: boolean, options: ClpctlGuardOptions = {}): ClpctlGuardStatus {
  const ctx = contextOf(options);
  const wrapper = classify(ctx);
  const active = wrapper === "ours" && savedOriginalGood(ctx);
  const applicable = wrapper === "ours" || wrapper === "known-original";
  const status: ClpctlGuardStatus = { enabled, active, applicable, wrapper };
  if (!active) status.reason = pausedReason(ctx, wrapper);
  if (wrapper !== "ours" && present(ctx.paths.backup)) status.leftover = true;
  return status;
}

function pausedReason(ctx: Context, wrapper: WrapperKind): string {
  if (wrapper === "ours") return "the saved copy of CloudPanel's original wrapper is missing or unrecognised";
  if (wrapper === "missing") return `${ctx.paths.wrapper} is missing`;
  if (wrapper === "unknown") {
    return `${ctx.paths.wrapper} is not a CloudPanel wrapper this version was built against, so it is left in place`;
  }
  return "CloudPanel's original wrapper is in place";
}

interface ClpctlGuardResult {
  /** The wrapper was written or removed. */
  changed: boolean;
  active: boolean;
  reason?: string;
}

/**
 * Anything but our own wrapper or a known original is left untouched and
 * reported, never thrown, so repair can call it every cycle.
 */
export function applyClpctlGuard(options: ClpctlGuardOptions = {}): ClpctlGuardResult {
  const ctx = contextOf(options);
  const wrapper = classify(ctx);

  if (wrapper === "ours") {
    if (!savedOriginalGood(ctx)) {
      return { changed: false, active: false, reason: pausedReason(ctx, "ours") };
    }
    // An older shipped wrapper, still ours, is upgraded to the current script.
    if (readFileSync(ctx.paths.wrapper, "utf8") !== WRAPPER_SCRIPT) {
      writeFileAtomic(ctx.paths.wrapper, WRAPPER_SCRIPT, { mode: 0o700 });
      return { changed: true, active: true };
    }
    return { changed: false, active: true };
  }

  if (wrapper !== "known-original") {
    return { changed: false, active: false, reason: pausedReason(ctx, wrapper) };
  }

  const original = readFileSync(ctx.paths.wrapper, "utf8");
  writeFileAtomic(ctx.paths.backup, original, { mode: 0o700, createParent: true });
  writeFileAtomic(ctx.paths.wrapper, WRAPPER_SCRIPT, { mode: 0o700 });
  return { changed: true, active: true };
}

/**
 * Put CloudPanel's original wrapper back, byte for byte, when ours is in place.
 * The saved copy is removed once the original is restored, or when the installed
 * wrapper is already a known original or missing, so nothing is left to apply.
 * A wrapper we do not recognise is left alone and its saved copy kept: it may be
 * an older hardened wrapper this build no longer lists, and deleting the copy
 * would strip the only path back to a working clpctl.
 */
export function restoreClpctlWrapper(options: ClpctlGuardOptions = {}): boolean {
  const ctx = contextOf(options);
  const wrapper = classify(ctx);
  if (wrapper !== "ours") {
    if (wrapper === "known-original" || wrapper === "missing") rmSync(ctx.paths.backup, { force: true });
    return false;
  }
  const original = trustedBytes(ctx.paths.backup, ctx.paths.rootUid);
  if (original === null || !KNOWN_ORIGINAL_SHA256.has(sha256(original))) {
    throw new Error("the saved copy of CloudPanel's original wrapper is missing, so it was not restored");
  }
  writeFileAtomic(ctx.paths.wrapper, original, { mode: 0o700 });
  rmSync(ctx.paths.backup, { force: true });
  return true;
}

function clpctlGuardOrError(enabled: boolean, options?: ClpctlGuardOptions): ClpctlGuardStatus | { error: string } {
  try { return clpctlGuardStatus(enabled, options); }
  catch (error) { return { error: errorMessage(error) }; }
}

export { OUR_SHA256 };

type ClpctlGuardState = ClpctlGuardStatus | { error: string };

function clpctlGuardLine(state: ClpctlGuardState): Status {
  if ("error" in state) return unknown(state.error);
  if (state.active) return mismatchLine(state.enabled, true);
  const why = state.reason ?? "";
  if (state.wrapper === "ours") {
    return { text: `${badge("Action needed", "bad")} <span>clpctl may not run. Restore CloudPanel's original wrapper${state.enabled ? `, then run ${commandHtml("clp-addons repair")} as root` : ""}.</span>`, why };
  }
  if (state.enabled) {
    if (state.wrapper === "known-original") return mismatchLine(true, false);
    return { text: `${badge("Paused", "warn")} <span>${state.wrapper === "missing" ? "CloudPanel's clpctl wrapper is missing."
      : "clp-addons does not know this version of clpctl, so it is left alone. A newer clp-addons may support it."}</span>`, why };
  }
  if (state.leftover && state.wrapper !== "unknown") return mismatchLine(false, false, true);
  if (state.leftover) return { text: `${badge("Not removed", "warn")} <span>clpctl was changed since this was on, so it is left alone.</span>`, why };
  return state.applicable ? "" : { text: "Switching this on has no effect with the clpctl on this server.", why };
}

type Options = { clpctlGuard?: ClpctlGuardOptions };

/** Replace CloudPanel's clpctlWrapper with one that closes the sudo-to-root injection. */
export const CLPCTL_GUARD_TWEAK = tweak<{ blockClpctlInjection: boolean }, Options, { clpctlGuard: ClpctlGuardState }>()({
  defaults: { blockClpctlInjection: true },
  state: ({ options, settings }) => ({ clpctlGuard: clpctlGuardOrError(settings.blockClpctlInjection, options.clpctlGuard) }),
  switch: {
    verb: "set-clpctl-guard",
    key: "blockClpctlInjection",
    timeout: CLPCTL_GUARD_GATEWAY_TIMEOUT_MS,
    set({ options, settings, save }, on) {
      if (on) {
        // On whether or not the wrapper can be swapped now: one this release does
        // not know leaves it paused, and repair applies it once a newer clp-addons
        // knows it. The page shows which.
        save({ blockClpctlInjection: true });
        applyClpctlGuard(options.clpctlGuard);
      } else {
        // Record the opt-out first, then restore. A restore that fails leaves the
        // hardened wrapper in place, so the setting is rolled back to on to match.
        save({ blockClpctlInjection: false });
        try {
          restoreClpctlWrapper(options.clpctlGuard);
        } catch (error) {
          save({ blockClpctlInjection: settings.blockClpctlInjection });
          throw error;
        }
      }
    },
  },
  repair: {
    // Re-applies the hardened wrapper after a CloudPanel update reinstalls the
    // original. One this release does not know is left in place, reported, not as
    // a failure.
    wrapper: {
      label: "clpctl wrapper guard",
      locked: true,
      run: ({ options, settings }) => {
        if (!settings.blockClpctlInjection) return null;
        const result = applyClpctlGuard(options.clpctlGuard);
        if (result.changed) return "clpctl wrapper guard put back";
        if (!result.active && result.reason) return `clpctl wrapper guard paused: ${result.reason}`;
        return null;
      },
    },
  },
  withdraw: {
    // It throws when our wrapper is in place but its saved original is gone.
    run: ({ options }) => { restoreClpctlWrapper(options.clpctlGuard); },
    // CloudPanel's wrapper is the vulnerable one, so ours goes back since the
    // setting still asks for it, rather than leave the box exposed until the
    // next repair. Best effort: a failure here must not hide the real one, and
    // repair retries.
    putBack: ({ options, settings }) => {
      if (!settings.blockClpctlInjection) return;
      try { applyClpctlGuard(options.clpctlGuard); } catch { /* repair re-applies */ }
    },
  },
  restore: { run: ({ options, settings }) => { if (settings.blockClpctlInjection) applyClpctlGuard(options.clpctlGuard); } },
  row: ({ clpctlGuard }, locked) => switchRow("set-clpctl-guard", {
    key: "blockClpctlInjection",
    title: "Restrict clpctl for site users",
    description: "Stops site users from reaching other sites or root through clpctl. They can no longer import databases with it and need their own database user for that.",
    checked: "error" in clpctlGuard ? true : clpctlGuard.enabled,
    extra: statusLine(clpctlGuardLine(clpctlGuard)),
  }, locked),
});
