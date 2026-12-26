(function () {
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
})();
