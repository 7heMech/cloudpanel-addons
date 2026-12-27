// The Theme & Branding logos and the installable app, for the head and header
// the addon pages draw themselves. CloudPanel's own pages have them baked into their templates;
// these pages ask root, at most once a minute, and the Panel Tweaks page
// forgets the answer when it changes the setting.

import { callGatewayAction, type ActionResult } from "./gateway-client";
import { mountPath } from "./mount";

/** Image URLs, light then dark; each falls back to the other, as on CloudPanel's pages. */
export interface PanelLogos {
  header: [string, string] | null;
  mark: [string, string] | null;
  favicon: string;
}

type Slots = { headerLight: string; headerDark: string; markLight: string; markDark: string; favicon: string };

const TTL_MS = 60_000;
let cached: { at: number; logos: PanelLogos | null; app: boolean } | null = null;
let refreshing: Promise<void> | null = null;
let generation = 0;

export function panelLogos(): PanelLogos | null {
  return cached?.logos ?? null;
}

/** Whether the panel can be installed as an app. */
export function panelAppOn(): boolean {
  return cached?.app ?? false;
}

export function forgetPanelLogos(): void {
  cached = null;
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

type Appearance = ActionResult<{ logos: Slots | null; app: boolean }>;
const askRoot = (): Promise<Appearance> => callGatewayAction("panel-tweaks", "appearance", [], undefined, { timeout: 5_000 });

export async function refreshPanelLogos(enabled: boolean, ask: typeof askRoot = askRoot): Promise<void> {
  if (!enabled) {
    forgetPanelLogos();
    return;
  }
  if (cached && Date.now() - cached.at < TTL_MS) return;
  refreshing ??= (async () => {
    const started = generation;
    let logos: PanelLogos | null = null;
    let app = false;
    try {
      const result = await ask();
      const data = result.ok ? result.data : undefined;
      logos = logosFromSlots(data?.logos ?? null);
      app = data?.app === true;
    } catch {
      // CloudPanel's own logo until the next try.
    }
    if (started === generation) cached = { at: Date.now(), logos, app };
  })().finally(() => { refreshing = null; });
  await refreshing;
}
