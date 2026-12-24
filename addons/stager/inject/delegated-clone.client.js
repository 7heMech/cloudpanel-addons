(function () {
  var links = document.querySelectorAll('a[data-clp-delegated-stager-clone]');
  if (!links.length) return;
  function dropAll() {
    Array.prototype.forEach.call(links, function (link) { link.remove(); });
  }
  clpMyAccess()
    .then(function (access) {
      if (access && access.grants && access.grants.stager === 'write') {
        Array.prototype.forEach.call(links, function (link) { link.removeAttribute('hidden'); });
      } else {
        dropAll();
      }
    })
    .catch(dropAll);
})();
