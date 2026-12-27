// The guides Setup offers. A guide shows its steps and nudges only once an
// administrator starts it, and ends when nothing in it is open any more.
import type { SetupItem, SetupView } from "./setup";

export interface SetupGuide {
  id: string;
  title: string;
  /** One line: what following it does. */
  description: string;
  /** Ids of the checked steps, in this order. */
  steps: string[];
}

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
    steps: ["dns-connection", "dns-automatic", "auto-ssl", "php-limits", "wordpress-plugins"],
  },
  {
    id: "mail",
    title: "Send site email through a mail service",
    description: "Use a mail service you choose instead of sending straight from this server.",
    steps: ["smtp-relay", "smtp-new-sites", "smtp-sites"],
  },
  {
    id: "cloudflare",
    title: "Put your sites behind Cloudflare",
    description: "Check that each site goes through Cloudflare, then refuse visitors who go around it.",
    // The edge defaults keep certificate renewals working once direct visitors
    // are refused, and forged visitor IPs would get around the refusal.
    steps: ["dns-connection", "sites-proxied", "cloudflare-edge", "real-ip", "hetzner-firewall", "netcup-firewall", "sites-cloudflare-only"],
  },
];

export const setupGuide = (id: string): SetupGuide | undefined => SETUP_GUIDES.find((guide) => guide.id === id);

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

/** A guide's steps as this administrator has them, with every prerequisite, so a locked step's way out is always in the same guide. */
export function guideItems(view: SetupView, { steps }: SetupGuide): SetupItem[] {
  const byId = new Map(view.steps.map((step) => [step.id, step]));
  const seen = new Set<string>();
  const items: SetupItem[] = [];
  const add = (item: SetupItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    for (const id of prerequisites(item)) if (byId.has(id)) add(byId.get(id)!);
    items.push(item);
  };
  for (const id of steps) if (byId.has(id)) add(byId.get(id)!);
  return orderSteps(items);
}

/** A locked step waits on an open one in the same guide, or on a skipped one, which leaves nothing to do. */
export const hasOpenStep = (items: SetupItem[]): boolean => items.some((item) => item.state === "todo");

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
