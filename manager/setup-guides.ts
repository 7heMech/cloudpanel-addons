// The guides Setup offers. A guide shows its steps and nudges only once an
// administrator starts it, and ends when nothing in it is open any more.
import { ADDONS } from "../addons/catalog";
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
  /** Checked steps that do the same for every site, so one of them done does this one too. */
  coveredBy?: string[];
}

export interface SetupGuide {
  id: string;
  title: string;
  /** One line: what following it does. */
  description: string;
  /** In this order: a checked step's id, or one marked by hand. */
  steps: (string | ManualStep)[];
}

/** A step as a guide lists it. */
export type GuideItem = SetupItem & { manual?: { linkLabel: string } };

export const SETUP_GUIDES: SetupGuide[] = [
  {
    id: "secure",
    title: "Secure this server",
    description: "Block repeated failed logins, install security updates automatically, fix CloudPanel's weak defaults and keep backups on other storage.",
    // Remote backups last: only they need an account elsewhere.
    steps: ["login-jails", "updates", "phpmyadmin", "real-ip", "panel-cert", "remote-backups"],
  },
  {
    id: "domain",
    title: "Give CloudPanel its own domain",
    description: "Open CloudPanel at an HTTPS address, refuse sign-ins anywhere else, and use a passkey instead of a password.",
    steps: ["dns-connection", "panel-hostname", "panel-gate", "passkeys"],
  },
  {
    id: "new-sites",
    title: "Set up new sites automatically",
    description: "New sites get DNS records, an SSL certificate and PHP limits, and WordPress ones your plugins.",
    steps: [
      "dns-connection",
      "dns-automatic",
      "auto-ssl",
      "php-limits",
      {
        id: "wordpress-plugins",
        title: "Choose plugins for new WordPress sites",
        detail: "The form for a new WordPress site starts with the plugins you choose here. You can still change them for each site.",
        addon: "wp-tools", href: "/addons/wp-tools/#wp-default-plugins", linkLabel: "Open WordPress Tools",
      },
    ],
  },
  {
    id: "mail",
    title: "Send site email through a mail service",
    description: "Use a mail service you choose instead of sending straight from this server.",
    steps: [
      "smtp-relay",
      "smtp-new-sites",
      {
        id: "smtp-sites",
        title: "Switch your existing sites over",
        detail: "Sites you already have keep sending straight from this server until you pick the mail service in their Mail column.",
        addon: "smtp", href: "/addons/smtp/#sites", linkLabel: "Open SMTP Relay",
      },
    ],
  },
  {
    id: "cloudflare",
    title: "Put your sites behind Cloudflare",
    description: "Check that each site goes through Cloudflare, then refuse visitors who go around it.",
    // The edge defaults keep certificate renewals working once direct visitors
    // are refused, and forged visitor IPs would get around the refusal.
    steps: [
      "dns-connection",
      {
        id: "sites-proxied",
        title: "Check that sites go through Cloudflare",
        detail: "In DNS, check that the records of each site you want behind Cloudflare are proxied. A site that is not stops answering once direct visitors are refused.",
        addon: "dns", href: "/addons/dns/#sites", linkLabel: "Open DNS",
      },
      "cloudflare-edge",
      "real-ip",
      "hetzner-firewall",
      "netcup-firewall",
      {
        id: "sites-cloudflare-only",
        title: "Refuse visitors who go around Cloudflare",
        detail: "Turn on Cloudflare only for each site that goes through Cloudflare. It then answers no one who comes to this server directly.",
        addon: "firewall", href: "/addons/firewall/#sites", linkLabel: "Open Firewall",
        coveredBy: ["hetzner-firewall", "netcup-firewall"],
      },
    ],
  },
  {
    id: "staging",
    title: "Test changes before they go live",
    description: "Copy a site to a staging address, try changes there, then push them to the live site.",
    steps: [
      {
        id: "staging-copy",
        title: "Create a staging copy",
        detail: "Point a hostname, such as staging.example.com, at this server first. Then copy a WordPress, PHP, static or Instatic site to it.",
        addon: "stager", href: "/addons/stager/new", linkLabel: "Open Stager",
      },
      {
        id: "staging-promote",
        title: "Promote tested changes back to live",
        detail: "Review the staging copy, then push its files and database changes back to the live site.",
        addon: "stager", href: "/addons/stager/", linkLabel: "Open Stager",
      },
    ],
  },
];

export const setupGuide = (id: string): SetupGuide | undefined => SETUP_GUIDES.find((guide) => guide.id === id);

const MANUAL_STEPS: ManualStep[] = SETUP_GUIDES.flatMap(({ steps }) => steps.filter((step) => typeof step !== "string"));

export const manualStepIds = (): string[] => MANUAL_STEPS.map((step) => step.id);

/**
 * Orders steps so any whose prerequisites are among them sits right below its
 * last one, keeping their order otherwise. Keeps a branch together both while
 * locked and after unlocking.
 */
function orderSteps<T extends Pick<SetupItem, "id" | "requires" | "blockedBy">>(steps: T[]): T[] {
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
  const base = { id: step.id, title: step.title, href: step.href, why: step.detail, addon: { name: step.addon, title, enabled } };
  const cover = enabled && view.steps.find((other) => step.coveredBy?.includes(other.id) && other.state === "done");
  if (cover) return { ...base, state: "done", reason: `The ${cover.title} does this for every site` };
  // A mark waits while the addon is off, as a checked step's result does.
  const [state, reason] = enabled && view.markedIds?.includes(step.id) ? ["done", "Marked as done by you"] as const
    : [view.skippedIds?.includes(step.id) ? "skipped" : "todo", enabled ? "Setup cannot check this, so mark it when it is done" : `${title} is off`] as const;
  return { ...base, state, reason, manual: { linkLabel: step.linkLabel } };
}

/** A guide's steps as this administrator has them, with every prerequisite, so a locked step's way out is always in the same guide. */
export function guideItems(view: SetupView, { steps }: SetupGuide): GuideItem[] {
  const byId = new Map(view.steps.map((step) => [step.id, step]));
  const listed = steps.flatMap((step): GuideItem | GuideItem[] => typeof step === "string" ? byId.get(step) ?? [] : manualItem(step, view));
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
