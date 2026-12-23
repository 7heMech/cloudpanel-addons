// The way into the Setup guide on every page an administrator opens, addon or
// CloudPanel's own. A link out of Setup names its step in `clp-setup`; this
// keeps it for the tab, so a page that reloads after saving still offers the
// way back. The guide is fetched only when it has something to show. It also
// draws the badge on CloudPanel's own Addons link.
var clpGuide = window.clpGuide || (function () {
  var KEY = 'clp-setup-return';
  var BADGE_KEY = 'clp-addons-badge';
  // The addon pages' own Setup link, kept by setup.client.js.
  var LINK_KEY = 'clp-setup-shown';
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

  // Drawn from the tab's last answer as the header is parsed, so it neither
  // flashes nor moves between pages. Addon pages have no such link and only keep the state.
  // The state names its administrator, and one for anyone but this page's is
  // dropped with the addon pages' Setup link; null clears both.
  function badge(state) {
    var known = state === undefined;
    var link = document.querySelector('.header .clp-addon-nav');
    var prev = null;
    try {
      prev = JSON.parse(sessionStorage.getItem(BADGE_KEY) || 'null');
      if (known) state = prev;
    } catch (error) {
      prev = null;
      if (known) state = null;
    }
    if (link && state && state.user !== link.getAttribute('data-user')) state = null;
    try {
      if (state && !known) {
        if (prev && prev.user && prev.user !== state.user) sessionStorage.removeItem(LINK_KEY);
        sessionStorage.setItem(BADGE_KEY, JSON.stringify(state));
      }
      else if (!state && (link || !known)) {
        sessionStorage.removeItem(BADGE_KEY);
        sessionStorage.removeItem(LINK_KEY);
      }
    } catch (error) {}
    if (!link) return;
    state = state || {};
    var count = Number(state.actions) || 0;
    var kind = count ? 'action' : state.setup || state.news ? 'dot' : '';
    var mark = link.querySelector('.clp-addons-badge');
    if (!kind && mark) mark.remove();
    if (kind && !mark) {
      mark = document.createElement('span');
      mark.setAttribute('aria-hidden', 'true');
      link.appendChild(mark);
    }
    if (kind) {
      var entering = !known && mark.className === '';
      mark.className = 'clp-addons-badge is-' + kind + (entering ? ' is-entering' : '');
      mark.textContent = kind === 'action' ? '!' : '';
    }
    var label = count ? 'Addons: ' + count + (count === 1 ? ' item needs' : ' items need') + ' action'
      : 'Addons' + (kind ? ': ' + [state.news ? 'unread changes' : '', state.setup ? 'open Setup steps' : ''].filter(Boolean).join(' and ') : '');
    link.title = label;
    if (kind) link.setAttribute('aria-label', label);
    else link.removeAttribute('aria-label');
  }
  badge();

  // The guide's reply, or null when the server refused it, which clears the badge too.
  function ask(query) {
    return fetch('/addons/api/setup/guide' + query, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (response) { return response.ok ? response.json().catch(function () { return null; }) : null; })
      .then(function (reply) {
        if (!reply || reply.ok !== true) reply = null;
        badge(reply && reply.badge || null);
        return reply;
      });
  }

  // A page the browser kept for Back paints the tab's latest state at once, then refreshes from the server.
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    badge();
    if (!document.querySelector('.header .clp-addon-nav')) return;
    ask('').catch(function () {});
  });

  // `due`: whether the release's pop-up may be due, which only the server knows.
  // Resolves to whether the guide mounted, or null when it could not be loaded; one fetch at a time per page.
  function start(due) {
    if (started) return started;
    if ((!due && !back) || !document.body || !Element.prototype.attachShadow) return Promise.resolve(false);
    started = ask(back ? '?bar=' + encodeURIComponent(back) : '')
      .then(function (reply) {
        var usable = reply && reply.script;
        if (back && !(usable && reply.bar)) {
          hold(false);
          if (reply) {
            try { sessionStorage.removeItem(KEY); } catch (error) {}
          }
        }
        if (!usable) return reply ? false : null;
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

  return { start: start, again: again, badge: badge };
})();
window.clpGuide = clpGuide;
