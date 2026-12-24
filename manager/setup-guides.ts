// The guides Setup offers. A guide shows its steps and nudges only once an
// administrator starts it, and ends when nothing in it is open any more.
import { ADDONS } from "../addons/catalog";
import { SETUP_LEVELS, type SetupLevel } from "../lib/addon-definition";
import type { SetupItem, SetupView } from "./setup";

/** A step no check can judge, so the administrator marks it as done. */
export interface ManualStep {
  /** Unique among the checked steps too: skips and marks are kept by it. */
  id: string;
  title: string;
  detail: string;
  /** Catalog key of the addon it is done in. */
  addon: string;
  href: string;
  linkLabel: string;
}

export interface SetupGuide {
  id: string;
  title: string;
  /** One line: what following it does. */
  description: string;
  /** Every checked step of one level, or these: a checked step's id, or one marked by hand. */
  steps: { level: SetupLevel } | (string | ManualStep)[];
}

/** A step as a guide lists it. */
export type GuideItem = Omit<SetupItem, "level"> & { manual?: { linkLabel: string } };

export const SETUP_GUIDES: SetupGuide[] = [
  {
    id: "secure",
    title: SETUP_LEVELS.secure,
    description: "Block repeated failed logins, install security updates automatically and close CloudPanel's weak defaults.",
    steps: { level: "secure" },
  },
  {
    id: "domain",
    title: SETUP_LEVELS.domain,
    description: "Give CloudPanel an HTTPS address of its own, then passkeys and a sign-in that answers only there.",
    steps: { level: "domain" },
  },
  {
    id: "sites",
    title: SETUP_LEVELS.sites,
    description: "Give new sites DNS records, SSL, PHP limits and outgoing mail, and keep backups off this server.",
    steps: { level: "sites" },
  },
  {
    id: "cloudflare-edge-lockdown",
    title: "Cloudflare edge lockdown",
    description: "Proxy every site through Cloudflare, then refuse visitors who go around it.",
    steps: [
      "dns-connection",
      {
        id: "sites-proxied",
        title: "Check that every site is proxied",
        detail: "In DNS, check that each site you plan to lock down has its records proxied through Cloudflare. One that is not stops answering once direct visitors are refused.",
        addon: "dns", href: "/addons/dns/#sites", linkLabel: "Open DNS sites",
      },
      {
        id: "sites-cloudflare-only",
        title: "Restrict HTTP and HTTPS to Cloudflare",
        detail: "Let only Cloudflare's addresses reach your sites on ports 80 and 443.",
        addon: "firewall", href: "/addons/firewall/#sites", linkLabel: "Open Firewall",
      },
      "panel-gate",
    ],
  },
  {
    id: "new-wordpress-automation",
    title: "Zero-touch WordPress onboarding",
    description: "Give new WordPress sites their DNS records, SSL, Varnish or MainWP and outgoing mail automatically.",
    steps: [
      "dns-automatic",
      "auto-ssl",
      {
        id: "wordpress-defaults",
        title: "Choose defaults for new WordPress sites",
        detail: "Choose whether new WordPress sites get CLP Varnish Cache and join your MainWP Dashboard.",
        addon: "wp-tools", href: "/addons/wp-tools/#settings", linkLabel: "Open WordPress Tools",
      },
      "smtp-new-sites",
    ],
  },
  {
    id: "staging-clones-live-dns",
    title: "Staging copies with live DNS",
    description: "Copy a site to a staging subdomain that gets its DNS records by itself, then push the changes back.",
    steps: [
      "dns-automatic",
      {
        id: "staging-copy",
        title: "Create a staging copy",
        detail: "Clone a WordPress, PHP, static, or Instatic site onto a staging hostname.",
        addon: "stager", href: "/addons/stager/new", linkLabel: "Open Stager",
      },
      {
        id: "staging-promote",
        title: "Promote tested changes back to live",
        detail: "Review the staging copy, then push its files and database changes back to the live site.",
        addon: "stager", href: "/addons/stager/", linkLabel: "Open Staging sites",
      },
    ],
  },
];

export const setupGuide = (id: string): SetupGuide | undefined => SETUP_GUIDES.find((guide) => guide.id === id);

const MANUAL_STEPS: ManualStep[] = SETUP_GUIDES.flatMap(({ steps }) => Array.isArray(steps) ? steps.filter((step) => typeof step !== "string") : []);

export const manualStepIds = (): string[] => MANUAL_STEPS.map((step) => step.id);

/**
 * Orders steps so any whose prerequisites are among them sits right below its
 * last one, keeping their order otherwise. Keeps a branch together both while
 * locked and after unlocking.
 */
export function orderSteps<T extends Pick<SetupItem, "id" | "requires" | "blockedBy">>(steps: T[]): T[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const step of steps) {
    const parentId = prerequisites(step).filter((id) => byId.has(id) && id !== step.id).at(-1);
    if (parentId) children.set(parentId, [...children.get(parentId) ?? [], step]);
    else roots.push(step);
  }
  const ordered = new Set<T>();
  const visit = (step: T) => {
    if (ordered.has(step)) return;
    ordered.add(step);
    for (const child of children.get(step.id) ?? []) visit(child);
  };
  for (const step of [...roots, ...steps]) visit(step);
  return [...ordered];
}

const prerequisites = (step: Pick<SetupItem, "requires" | "blockedBy">): string[] => step.requires ?? step.blockedBy?.map((need) => need.id) ?? [];

function manualItem(step: ManualStep, view: SetupView): GuideItem {
  const title = ADDONS[step.addon]!.title;
  const enabled = view.enabledAddons?.includes(step.addon) ?? false;
  // A mark waits while the addon is off, as a checked step's result does.
  const [state, reason] = enabled && view.markedIds?.includes(step.id) ? ["done", "Marked as done by you"] as const
    : [view.skippedIds?.includes(step.id) ? "skipped" : "todo", enabled ? "Setup cannot check this, so mark it when it is done" : `${title} is off`] as const;
  return { id: step.id, title: step.title, href: step.href, why: step.detail, addon: { name: step.addon, title, enabled }, state, reason, manual: { linkLabel: step.linkLabel } };
}

/** A guide's steps as this administrator has them, with every prerequisite, so a locked step's way out is always in the same guide. */
export function guideItems(view: SetupView, { steps }: SetupGuide): GuideItem[] {
  const byId = new Map(view.steps.map((step) => [step.id, step]));
  const listed: GuideItem[] = Array.isArray(steps)
    ? steps.flatMap((step) => typeof step === "string" ? byId.get(step) ?? [] : manualItem(step, view))
    : view.steps.filter((step) => step.level === steps.level);
  const seen = new Set<string>();
  const items: GuideItem[] = [];
  const add = (item: GuideItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    for (const id of prerequisites(item)) if (byId.has(id)) add(byId.get(id)!);
    items.push(item);
  };
  listed.forEach(add);
  return orderSteps(items);
}

/** A locked step waits on an open one in the same guide, or on a skipped one, which leaves nothing to do. */
export const hasOpenStep = (items: GuideItem[]): boolean => items.some((item) => item.state === "todo");

/** The guides this administrator started that still have something to do: what Setup shows open and nudges about. */
export function openGuides(view: SetupView): SetupGuide[] {
  return view.off || !view.guides?.length ? [] : SETUP_GUIDES.filter((guide) => view.guides!.includes(guide.id) && hasOpenStep(guideItems(view, guide)));
}

/** The started guides with nothing left to do, which root forgets so a step undone later does not start them again. */
export function finishedGuides(view: SetupView): string[] {
  if (view.off || !view.guides?.length) return [];
  return SETUP_GUIDES.filter((guide) => {
    if (!view.guides!.includes(guide.id)) return false;
    const items = guideItems(view, guide);
    return items.length > 0 && !hasOpenStep(items);
  }).map((guide) => guide.id);
}
