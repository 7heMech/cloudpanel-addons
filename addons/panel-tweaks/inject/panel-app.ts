// CloudPanel's three layouts link the manifest that makes the panel an app.

import type { AddonTarget } from "../../../lib/addon-target";
import { panelAppHeadHtml } from "../../../lib/panel-app";
import { TEMPLATES } from "../../../lib/panel-anchors";
import REGISTER_JS from "./app-worker-register.client.js" with { type: "text" };
import { HEAD_ANCHOR } from "./branding";

export function panelAppSnippet(on: boolean, url: string): string {
  if (!on) return "";
  return `{% verbatim %}${panelAppHeadHtml(url)}<script>${REGISTER_JS.replace("WORKER_URL", `${url}/branding/app-worker.js`)}</script>{% endverbatim %}`;
}

export function panelAppTargets(on: () => boolean): AddonTarget[] {
  return ([["app-head", TEMPLATES.layout], ["app-head-admin", TEMPLATES.adminLayout], ["app-head-login", TEMPLATES.loginLayout]] as const)
    .map(([slug, template]) => ({
      slug, template, anchorBefore: HEAD_ANCHOR, required: false, snippet: (url: string) => panelAppSnippet(on(), url),
    }));
}
