// The way into the Setup guide on every page an administrator opens, addon or
// CloudPanel's own. A link out of Setup names its step in `clp-setup`; this
// keeps it for the tab, so a page that reloads after saving still offers the
// way back. The guide is fetched only when it has something to show. It also
// draws the badge on the header's Addons link, and beside Setup in the menu it
// opens on our own pages what is behind it there.
var clpGuide = window.clpGuide || (function () {
  var KEY = 'clp-setup-return';
  var BADGE_KEY = 'clp-addons-badge';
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
      // CloudPanel goes on to pages below the one a step opened, such as a backup provider's form.
      if (saved && typeof saved.id === 'string' && (location.pathname + '/').indexOf(saved.path + '/') === 0) back = saved.id;
    }
  } catch (error) {}

  // The bar's place is held from the first paint, so the page does not jump when it arrives.
  // CloudPanel pins its footer to the same place, above the bar, so it is hidden until the bar goes.
  var BAR_SPACE = '59px';
  function hold(on) {
    var footerOff = document.getElementById('clp-setup-bar-style');
    if (footerOff && !on) footerOff.remove();
    if (on && !footerOff) {
      footerOff = document.createElement('style');
      footerOff.id = 'clp-setup-bar-style';
      footerOff.textContent = '.footer.fixed-bottom { display: none; }';
      document.head.appendChild(footerOff);
    }
    var style = document.body && document.body.style;
    if (!style) return;
    if (on && !style.paddingBottom) style.paddingBottom = BAR_SPACE;
    else if (!on && style.paddingBottom === BAR_SPACE) style.paddingBottom = '';
  }
  if (back && Element.prototype.attachShadow) {
    if (document.body) hold(true);
    else document.addEventListener('DOMContentLoaded', function () { hold(true); }, { once: true });
  }

  function mark(link, kind, fade) {
    var el = link.querySelector('.clp-addons-badge');
    if (!kind) {
      if (el) el.remove();
      return;
    }
    if (el) fade = false;
    else {
      el = document.createElement('span');
      el.setAttribute('aria-hidden', 'true');
      link.appendChild(el);
    }
    el.className = 'clp-addons-badge is-' + kind + (fade ? ' is-entering' : '');
    el.textContent = kind === 'action' ? '!' : '';
  }

  // Drawn from the tab's last answer as the header is parsed, so it neither
  // flashes nor moves between pages. The Admin Area has no such link and only
  // keeps the state. The state names its administrator, and one for anyone but
  // this page's is dropped; null clears it.
  function badge(state) {
    var known = state === undefined;
    var link = document.querySelector('.clp-addon-nav');
    try {
      if (known) state = JSON.parse(sessionStorage.getItem(BADGE_KEY) || 'null');
    } catch (error) {
      state = null;
    }
    if (link && state && state.user !== link.getAttribute('data-user')) state = null;
    try {
      if (state && !known) sessionStorage.setItem(BADGE_KEY, JSON.stringify(state));
      else if (!state && (link || !known)) sessionStorage.removeItem(BADGE_KEY);
    } catch (error) {}
    if (!link) return;
    state = state || {};
    var count = Number(state.actions) || 0;
    var steps = Number(state.steps) || 0;
    var kind = count ? 'action' : steps || state.news ? 'dot' : '';
    // What a page already draws while it loads is no change to fade in.
    var fade = !known && document.readyState !== 'loading';
    mark(link, kind, fade);
    // Our own pages name what the menu is; a tooltip would cover it.
    var name = link.getAttribute('data-name');
    var label = (name || 'Addons') + (count ? ': ' + count + (count === 1 ? ' item needs' : ' items need') + ' action'
      : kind ? ': ' + [state.news ? 'unread changes' : '', steps ? 'open Setup steps' : ''].filter(Boolean).join(' and ') : '');
    if (!name) link.title = label;
    if (name || kind) link.setAttribute('aria-label', label);
    else link.removeAttribute('aria-label');
    var tab = document.getElementById('clp-setup-tab');
    if (!tab) return;
    var why = count ? count + (count === 1 ? ' needs' : ' need') + ' action' : steps ? steps + (steps === 1 ? ' step' : ' steps') + ' left' : '';
    tab.title = why;
    if (why) tab.setAttribute('aria-label', 'Setup: ' + why);
    else tab.removeAttribute('aria-label');
    mark(tab, count ? 'action' : steps ? 'dot' : '', fade);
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

  /** The badge as it is now, after something on the page may have changed its reasons. */
  function refresh() {
    return ask('').catch(function () {});
  }

  // A page the browser kept for Back paints the tab's latest state at once, then refreshes from the server.
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    badge();
    if (document.querySelector('.clp-addon-nav')) refresh();
  });

  // Asks for the badge, the release's pop-up if it is due and the bar back to Setup.
  // Resolves to whether the guide mounted, or null when it could not be loaded; one fetch at a time per page.
  function start() {
    if (started) return started;
    if (!document.body || !Element.prototype.attachShadow) return Promise.resolve(false);
    // Only an addon page asks about usage sharing, so it says it is one.
    var query = [location.pathname.indexOf('/addons') === 0 ? 'addons=1' : '', back ? 'bar=' + encodeURIComponent(back) : ''].filter(Boolean).join('&');
    started = ask(query ? '?' + query : '')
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
      return start();
    }).then(function (shown) {
      reopening = null;
      return shown;
    }, function () {
      reopening = null;
      return null;
    });
    return reopening;
  }

  return { start: start, again: again, badge: badge, refresh: refresh };
})();
window.clpGuide = clpGuide;
