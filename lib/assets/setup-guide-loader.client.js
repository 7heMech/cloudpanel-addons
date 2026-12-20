// The way into the Setup guide on every page an administrator opens, addon or
// CloudPanel's own. A link out of Setup names its step in `clp-setup`; this
// keeps it for the tab, so a page that reloads after saving still offers the
// way back. The guide is fetched only when it has something to show.
var clpGuide = window.clpGuide || (function () {
  var KEY = 'clp-setup-return';
  var arrived = false;
  var back = '';
  var started = false;
  try {
    var url = new URL(location.href);
    var id = url.searchParams.get('clp-setup');
    if (id !== null) {
      url.searchParams.delete('clp-setup');
      history.replaceState(history.state, '', url.pathname + url.search + url.hash);
      if (/^[A-Za-z0-9:_-]{1,80}$/.test(id)) {
        arrived = true;
        back = id;
      }
    }
  } catch (error) {}
  // Without storage the bar still shows, but not after a reload.
  try {
    if (location.pathname.indexOf('/addons/setup') === 0) {
      back = '';
      sessionStorage.removeItem(KEY);
    } else if (back) {
      sessionStorage.setItem(KEY, JSON.stringify({ id: back, path: location.pathname }));
    } else {
      var saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      if (saved && saved.path === location.pathname && typeof saved.id === 'string') back = saved.id;
    }
  } catch (error) {}

  // `ask`: whether the release's pop-up may be due, which only the server knows.
  function start(ask) {
    if (started || (!ask && !back) || !document.body || !Element.prototype.attachShadow) return;
    started = true;
    fetch('/addons/api/setup/guide' + (back ? '?bar=' + encodeURIComponent(back) : ''), {
      credentials: 'same-origin', headers: { Accept: 'application/json' },
    })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (reply) {
        if (!reply || reply.ok !== true || !reply.script) return;
        var host = document.createElement('div');
        host.id = 'clp-setup-guide';
        var root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<style>' + reply.css + '</style>';
        document.body.appendChild(host);
        var theme = function () { host.classList.toggle('dark', document.documentElement.classList.contains('dark')); };
        theme();
        new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        window.__clpGuide = { root: root, popup: reply.popup || '', bar: reply.bar || '', arrived: arrived, id: back };
        var script = document.createElement('script');
        script.textContent = reply.script;
        document.head.appendChild(script);
      })
      .catch(function () {});
  }
  function again() {
    var host = document.getElementById('clp-setup-guide');
    if (host) host.remove();
    started = false;
    start(true);
  }

  return { start: start, again: again };
})();
window.clpGuide = clpGuide;
