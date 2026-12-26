// The signed-in account's delegated access, or null. Scripts on one
// CloudPanel page share one answer, whichever of the addons are on.
function clpMyAccess(domain) {
  var shared = window.__clpMyAccess || (window.__clpMyAccess = {});
  var url = '/addons/api/my-access' + (domain ? '?domain=' + encodeURIComponent(domain) : '');
  if (!shared[url]) {
    shared[url] = fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (reply) { return reply && reply.ok && reply.data ? reply.data : null; })
      .catch(function () { return null; });
  }
  return shared[url];
}
