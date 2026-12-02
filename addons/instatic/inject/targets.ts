import type { AddonTarget } from "../../../lib/addon-target";
import { TEMPLATES } from "../../../lib/panel-anchors";

function cardMarkup(url: string, extraAttrs = ""): string {
  return `<div class="application"${extraAttrs}>
            <div class="application-image" style="height:160px;display:flex;align-items:center;justify-content:center">
              <svg role="img" aria-label="Instatic CMS" width="80" height="80" style="display:block;max-width:100%;max-height:100%;margin:auto" viewBox="0 0 256 256" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect width="256" height="256" fill="white"/>
                <path d="M167.667 207.333V227.167H88.3333V207.333H167.667ZM88.3333 207.333H48.6667V187.5H88.3333V207.333ZM207.333 207.333H167.667V187.5H207.333V207.333ZM48.6667 187.5H28.8333V167.667H48.6667V187.5ZM167.667 187.5H88.3333V167.667H167.667V187.5ZM227.167 187.5H207.333V167.667H227.167V187.5ZM88.3333 167.667H48.6667V147.833H88.3333V167.667ZM207.333 167.667H167.667V147.833H207.333V167.667ZM48.6667 147.833H28.8333V128H48.6667V147.833ZM167.667 48.6667H207.333V68.5H227.167V108.167H207.333V128H167.667V147.833H88.3333V128H48.6667V108.167H28.8333V68.5H48.6667V48.6667H88.3333V28.8333H167.667V48.6667ZM227.167 147.833H207.333V128H227.167V147.833Z" fill="black"/>
                <path d="M0 0h20v20H0zM236 0h20v20h-20zM236 236h20v20h-20zM0 236h20v20H0z" fill="black"/>
              </svg>
            </div>
            <div class="deploy-application-container">
              <a href="${url}/new?from=new-site" class="btn btn-white">Create an Instatic site</a>
            </div>
          </div>`;
}

const DELEGATED_NEW_SITE_SCRIPT = `(function () {
  var card = document.querySelector('[data-clp-delegated-instatic-new]');
  if (!card) return;
  fetch('/addons/api/my-access', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (reply) {
      if (reply && reply.ok && reply.data && reply.data.grants && reply.data.grants.instatic === 'write') {
        card.removeAttribute('hidden');
      } else {
        card.remove();
      }
    })
    .catch(function () { card.remove(); });
})();`;

export const INSTATIC_TARGETS: AddonTarget[] = [
  {
    slug: "new-site-card",
    template: TEMPLATES.newSite,
    anchorAfter: '<div class="site-type-container">',
    required: false,
    snippet: (url) => `
          {% if is_granted('ROLE_ADMIN') or is_granted('ROLE_SITE_MANAGER') %}
          ${cardMarkup(url, "{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-instatic-new=\"1\" hidden{% endif %}")}
          {% if not is_granted('ROLE_ADMIN') %}<script>${DELEGATED_NEW_SITE_SCRIPT}</script>{% endif %}
          {% endif %}`,
  },
];
