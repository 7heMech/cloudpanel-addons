(function () {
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
})();
