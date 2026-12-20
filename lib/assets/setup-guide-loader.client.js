// The way into the Setup guide on every page an administrator opens, addon or
// CloudPanel's own. A link out of Setup names its step in `clp-setup`; this
// keeps it for the tab, so a page that reloads after saving still offers the
// way back. The guide is fetched only when it has something to show.
var clpGuide = window.clpGuide || (function () {
  var KEY = 'clp-setup-return';
  var arrived = false;
  var back = '';
  var started = null;
  var reopening = null;
  var observer = null;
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

  // The bar's place is held from the first paint, so the page does not jump when it arrives.
  var BAR_SPACE = '59px';
  function hold(on) {
    var style = document.body && document.body.style;
    if (!style) return;
    if (on && !style.paddingBottom) style.paddingBottom = BAR_SPACE;
    else if (!on && style.paddingBottom === BAR_SPACE) style.paddingBottom = '';
  }
  if (back && Element.prototype.attachShadow) {
    if (document.body) hold(true);
    else document.addEventListener('DOMContentLoaded', function () { hold(true); }, { once: true });
  }

  // `ask`: whether the release's pop-up may be due, which only the server knows.
  // Resolves to whether the guide mounted, or null when it could not be loaded; one fetch at a time per page.
  function start(ask) {
    if (started) return started;
    if ((!ask && !back) || !document.body || !Element.prototype.attachShadow) return Promise.resolve(false);
    started = fetch('/addons/api/setup/guide' + (back ? '?bar=' + encodeURIComponent(back) : ''), {
      credentials: 'same-origin', headers: { Accept: 'application/json' },
    })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (reply) {
        var usable = reply && reply.ok === true && reply.script;
        if (back && !(usable && reply.bar)) {
          hold(false);
          if (reply && reply.ok === true) {
            try { sessionStorage.removeItem(KEY); } catch (error) {}
          }
        }
        if (!usable) return reply && reply.ok === true ? false : null;
        var host = document.createElement('div');
        host.id = 'clp-setup-guide';
        var root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<style>' + reply.css + '</style>';
        document.body.appendChild(host);
        var theme = function () { host.classList.toggle('dark', document.documentElement.classList.contains('dark')); };
        theme();
        observer = new MutationObserver(theme);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        window.__clpGuide = { root: root, popup: reply.popup || '', bar: reply.bar || '', arrived: arrived, id: back };
        var script = document.createElement('script');
        script.textContent = reply.script;
        document.head.appendChild(script);
        script.remove();
        return true;
      })
      .catch(function () {
        if (back) hold(false);
        return null;
      });
    return started;
  }
  // Setup's "Show the update pop-up again": the guide anew, once at a time.
  function again() {
    if (reopening) return reopening;
    reopening = Promise.resolve(started).then(function () {
      var host = document.getElementById('clp-setup-guide');
      if (host) host.remove();
      if (observer) observer.disconnect();
      observer = null;
      started = null;
      return start(true);
    }).then(function (shown) {
      reopening = null;
      return shown;
    }, function () {
      reopening = null;
      return null;
    });
    return reopening;
  }

  return { start: start, again: again };
})();
window.clpGuide = clpGuide;
