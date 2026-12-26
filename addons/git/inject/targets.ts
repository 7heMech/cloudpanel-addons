import type { AddonTarget } from "../../../lib/addon-target";
import { ROW_ACTION_CLASS } from "../../../lib/row-actions";
import { DELEGATED_ADDONS } from "../../../lib/delegated-addons";
import { MY_ACCESS_JS } from "../../../lib/my-access";
import { siteTabTarget } from "../../../lib/site-tab-target";
import SITE_LIST_SCRIPT from "./site-list.client.js" with { type: "text" };
import { ANCHORS, TEMPLATES } from "../../../lib/panel-anchors";

const LABEL = DELEGATED_ADDONS.git.siteTab!.label;

export const GIT_TARGETS: AddonTarget[] = [
  siteTabTarget("git"),
  {
    // Left of the panel's own Manage, which keeps the rightmost place: the
    // fleet is where an operator decides which site to deploy, and CloudPanel's
    // own site list is the fleet page they are already on.
    //
    // Hidden as it is rendered. Whether a site has a repository is in this
    // addon's own record, which Twig cannot see, so the row offers the link
    // only once the script below has said which sites deploy, and drops it
    // from the rows that do not.
    slug: "site-list-action",
    template: TEMPLATES.sites,
    anchorBefore: ANCHORS.siteManageLink,
    required: false,
    snippet: (url) => `
        <a class="clp-addons-git-row ${ROW_ACTION_CLASS}"{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-git="1"{% endif %} data-domain="{{ site.domainName }}" hidden
          href="${url}?domain={{ site.domainName|url_encode }}" style="margin-right: 0.75rem; white-space: nowrap;">${LABEL}</a>`,
  },
  {
    // After the table rather than inside the loop, so one page asks once.
    slug: "site-list-script",
    template: TEMPLATES.sites,
    anchorAfter: `                </tbody>
              </table>`,
    required: false,
    snippet: (url) => `
              <script>${MY_ACCESS_JS}\n${SITE_LIST_SCRIPT.split("ADDON_URL").join(url)}</script>`,
  },
];
