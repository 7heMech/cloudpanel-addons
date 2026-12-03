// These snippets use Twig's `site`, so they are only correct in templates that
// set it as a loop variable; check before adding a target elsewhere.

import type { AddonTarget } from "../../../lib/addon-target";
import { ADDON_SITE_TABS } from "../../../lib/site-context";
import { MENU_ONLY_CLASS, MENU_ONLY_STYLE } from "../../../lib/row-actions";
import { ANCHORS, TEMPLATES } from "../../../lib/panel-anchors";

const TAB_LABEL = ADDON_SITE_TABS.find((tab) => tab.slug === "stager")!.label;

/**
 * Mirrors CLONABLE_TYPES in addons/stager/action.ts as literal `site.type`
 * values, so a Node.js or Python site shows no action that only answers with
 * an error. Twig cannot see whether a reverse proxy fronts an Instatic
 * instance, so the action shows on every reverse proxy and the action refuses
 * the others by name.
 */
const CLONABLE = "{% if site.type in ['php', 'static', 'reverse-proxy'] %}";

const DELEGATED_CLONE_SCRIPT = `(function () {
  var links = document.querySelectorAll('a[data-clp-delegated-stager-clone]');
  if (!links.length) return;
  function dropAll() {
    Array.prototype.forEach.call(links, function (link) { link.remove(); });
  }
  fetch('/addons/api/my-access', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (reply) {
      if (reply && reply.ok && reply.data && reply.data.grants && reply.data.grants.stager === 'write') {
        Array.prototype.forEach.call(links, function (link) { link.removeAttribute('hidden'); });
      } else {
        dropAll();
      }
    })
    .catch(dropAll);
})();`;

export const STAGER_TARGETS: AddonTarget[] = [
  {
    // Shares the DNS, Git and Maintenance tabs' anchor. anchorAfter snippets
    // go in reverse addon order, giving Logs, DNS, Git, Maintenance, Staging --
    // the order ADDON_SITE_TABS gives the reproduced strip.
    // CloudPanel Users never receive Stager.
    slug: "site-tab",
    template: TEMPLATES.siteTabs,
    anchorAfter: ANCHORS.siteLogsTab,
    required: true,
    snippet: (url) => `
        {% if is_granted('ROLE_ADMIN') or is_granted('ROLE_SITE_MANAGER') %}${CLONABLE}
          <li{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-tab="stager" hidden{% endif %}>
            <a href="${url}?domain={{ site.domainName|url_encode }}">${TAB_LABEL}</a>
          </li>
        {% endif %}{% endif %}`,
  },
  // Cloning is rare, so it is menu-only. The hiding rule is emitted here, not
  // by the addon that draws the menu, so a box without that menu shows it in
  // neither place.
  {
    slug: "site-list-style",
    template: TEMPLATES.sites,
    anchorBefore: ANCHORS.sitesTable,
    required: false,
    snippet: () => `
          {% if is_granted('ROLE_ADMIN') or is_granted('ROLE_SITE_MANAGER') %}
          <style>${MENU_ONLY_STYLE}</style>
          {% endif %}`,
  },
  {
    slug: "site-list-action",
    template: TEMPLATES.sites,
    anchorAfter: ANCHORS.siteManageLink,
    required: false,
    snippet: (url) => `
        {% if is_granted('ROLE_ADMIN') or is_granted('ROLE_SITE_MANAGER') %}${CLONABLE}
          <a class="${MENU_ONLY_CLASS}"{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-stager-clone="1" hidden{% endif %} href="${url}/new?source={{ site.domainName|url_encode }}">Clone</a>
        {% endif %}{% endif %}`,
  },
  {
    slug: "site-list-script",
    template: TEMPLATES.sites,
    anchorAfter: `                </tbody>
              </table>`,
    required: false,
    snippet: () => `
              {% if is_granted('ROLE_SITE_MANAGER') and not is_granted('ROLE_ADMIN') %}
              <script>${DELEGATED_CLONE_SCRIPT}</script>
              {% endif %}`,
  },
];
