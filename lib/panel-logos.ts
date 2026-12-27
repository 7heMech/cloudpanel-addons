// The Theme & Branding logos and the installable app, for the head and header
// the addon pages draw themselves. CloudPanel's own pages have them baked into their templates;
// these pages ask root, at most once a minute, and the Panel Tweaks page
// forgets the answer when it changes the setting.

import { callGatewayAction, type ActionResult } from "./gateway-client";
import { mountPath } from "./mount";
import type { PanelAppIcon } from "./panel-app";

/** Image URLs, light then dark; each falls back to the other, as on CloudPanel's pages. */
export interface PanelLogos {
  header: [string, string] | null;
  mark: [string, string] | null;
  favicon: string;
}

type Slots = { headerLight: string; headerDark: string; markLight: string; markDark: string; favicon: string };

/** What root answers `appearance` with. */
export interface PanelAppearance { logos: Slots | null; app: boolean; icons: PanelAppIcon[] }

const TTL_MS = 60_000;
/** A failed answer is asked for again sooner, but not by every request of a page. */
const FAILED_TTL_MS = 5_000;
let cached: { until: number; logos: PanelLogos | null; appearance: PanelAppearance | null } | null = null;
let refreshing: Promise<void> | null = null;
let generation = 0;

export function panelLogos(): PanelLogos | null {
  return cached?.logos ?? null;
}

/** Whether the panel can be installed as an app. */
export function panelAppOn(): boolean {
  return cached?.appearance?.app ?? false;
}

export function forgetPanelLogos(): void {
  cached = null;
  // An answer asked for before the change is not waited for, nor kept.
  refreshing = null;
  generation++;
}

export function logosFromSlots(slots: Slots | null): PanelLogos | null {
  if (!slots) return null;
  const url = (name: string) => name ? `${mountPath("panel-tweaks")}/branding/${encodeURIComponent(name)}` : "";
  const pair = (light: string, dark: string): [string, string] | null =>
    light || dark ? [url(light || dark), url(dark || light)] : null;
  const logos = {
    header: pair(slots.headerLight, slots.headerDark),
    mark: pair(slots.markLight, slots.markDark),
    favicon: url(slots.favicon),
  };
  return logos.header || logos.mark || logos.favicon ? logos : null;
}

const askRoot = (): Promise<ActionResult<PanelAppearance>> =>
  callGatewayAction("panel-tweaks", "appearance", [], undefined, { timeout: 5_000 });

export async function refreshPanelLogos(enabled: boolean, ask: typeof askRoot = askRoot): Promise<void> {
  if (!enabled) {
    forgetPanelLogos();
    return;
  }
  if (cached && Date.now() < cached.until) return;
  // Started after the assignment, or an answer given at once would be followed by it.
  refreshing ??= Promise.resolve().then(async () => {
    const started = generation;
    let logos: PanelLogos | null = null;
    let appearance: PanelAppearance | null = null;
    try {
      const result = await ask();
      if (result.ok && result.data) {
        logos = logosFromSlots(result.data.logos);
        appearance = result.data;
      }
    } catch {
      // CloudPanel's own logo until the next try.
    }
    // Changed meanwhile, so whoever waited gets the new answer.
    if (started !== generation) return refreshPanelLogos(true, ask);
    cached = { until: Date.now() + (appearance ? TTL_MS : FAILED_TTL_MS), logos, appearance };
    refreshing = null;
  });
  await refreshing;
}

/** For the installable app's own files; null when root did not answer. */
export async function panelAppearance(): Promise<PanelAppearance | null> {
  await refreshPanelLogos(true);
  return cached?.appearance ?? null;
}
