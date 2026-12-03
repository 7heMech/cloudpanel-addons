(function () {
  var links = document.querySelectorAll('a.clp-addons-git-row[data-domain]');
  if (!links.length) return;
  function dropAll() {
    Array.prototype.forEach.call(links, function (link) { link.remove(); });
  }
  function loadSites() {
    fetch("ADDON_URL/api/sites", {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (payload) {
        var deployed = {};
        if (payload && payload.ok === true) {
          (payload.domains || []).forEach(function (domain) { deployed[domain] = true; });
        }
        // Removed rather than left hidden: a row's actions may
        // have been moved into Panel Tweaks' menu by now, and
        // the menu styles the links inside it back into view.
        Array.prototype.forEach.call(links, function (link) {
          if (deployed[(link.dataset.domain || '').toLowerCase()]) link.hidden = false;
          else link.remove();
        });
      })
      .catch(dropAll);
  }
  if (links[0].hasAttribute('data-clp-delegated-git')) {
    fetch("/addons/api/my-access", {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (reply) {
        var level = reply && reply.ok && reply.data && reply.data.grants ? reply.data.grants.git : 'off';
        if (level === 'read' || level === 'write') loadSites();
        else dropAll();
      })
      .catch(dropAll);
    return;
  }
  loadSites();
})();
