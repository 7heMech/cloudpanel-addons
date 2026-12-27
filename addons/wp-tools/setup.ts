import type { SetupCheck, SetupStep } from "../../lib/addon-definition";
import { named } from "../../lib/named";
import { newSitePlugins } from "./action";

export function newSitePluginsCheck(plugins: string[]): SetupCheck {
  return plugins.length
    ? { state: "done", reason: `New WordPress sites get ${named(plugins)}` }
    : { state: "todo", reason: "No plugins are chosen" };
}

export const WP_TOOLS_SETUP: SetupStep[] = [
  {
    id: "wordpress-plugins", title: "Choose plugins for new WordPress sites", href: "/addons/wp-tools/#wp-default-plugins",
    why: "The form for a new WordPress site starts with the plugins you choose here. You can still change them for each site.",
    check: () => newSitePluginsCheck(newSitePlugins()),
  },
];
