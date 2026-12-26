// What an administrator is told before an addon is enabled or disabled: the
// Addons page asks with these lines, and the CLI, the menu, the installer and a
// panel job's output print them without asking.
import type { AddonDefinition } from "./addon-definition";
import { DELEGATED_ADDONS, isDelegatableAddon } from "./delegated-addons";
import { lockState, type LockState } from "./root-locks";
import { serviceInstalled } from "./systemd";

/** Each unit `ensureRequiredUnits` can install, and what installing it does. */
const INSTALLS: Record<string, { name: string; how: string }> = {
  docker: {
    name: "Docker",
    how: "Docker is not installed. Its own installer, from get.docker.com, adds Docker's package repository and installs Docker Engine, which takes a few minutes.",
  },
  postfix: {
    name: "Postfix",
    how: "Postfix is not installed. It is installed from this server's package sources and accepts mail only from the server itself.",
  },
};

export interface EnableNotice {
  /** Empty for an addon that changes nothing until it is set up, which is enabled without asking. */
  lines: string[];
  /** What gets installed, such as "Docker", for the button. */
  installs: string;
}

type Described = Pick<AddonDefinition, "name" | "title" | "requiresUnits" | "enabling">;

export function enableNotice(
  spec: Described,
  facts: { lock?: LockState; installed?: (unit: string) => boolean } = {},
): EnableNotice {
  const installed = facts.installed ?? serviceInstalled;
  const missing = (spec.requiresUnits ?? []).flatMap((unit) => INSTALLS[unit] && !installed(unit) ? [INSTALLS[unit]] : []);
  const lines = [...missing.map((item) => item.how), ...(spec.enabling ?? [])];
  // "Unless", because Access may already have it off.
  if (isDelegatableAddon(spec.name) && DELEGATED_ADDONS[spec.name].siteManagerDefault === "write") {
    lines.push("Site Managers can use it on their own sites at once, unless you turn that off under Access.");
  }
  const lock = facts.lock ?? lockState(spec.name);
  if (lock !== "unlocked") {
    const damaged = lock === "damaged";
    lines.push(`${damaged ? `Root's lock file cannot be read or trusted, so ${spec.title} counts as locked` : `Root has locked ${spec.title}`}: once it is on, the panel cannot switch its protections off or disable it until root ${
      damaged ? "repairs the file, which clp-addons lock explains" : `runs clp-addons unlock ${spec.name}`}.`);
  }
  return { lines, installs: missing.map((item) => item.name).join(" and ") };
}

/** What disabling leaves, stops or sets back, then in one line what is true of every addon. */
export function disableLines(spec: Pick<AddonDefinition, "targets" | "disabling">): string[] {
  const kept = spec.disabling?.length ? "Its other settings are kept" : "Its settings are kept";
  return [...(spec.disabling ?? []), spec.targets.length ? `${kept}, and its additions to CloudPanel's pages are removed.` : `${kept}.`];
}
