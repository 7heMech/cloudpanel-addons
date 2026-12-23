// The Setup guide, mounted by the loader in a shadow root so neither the
// addons' nor CloudPanel's stylesheet reaches it: the pop-up a release opens
// with, the bar back to Setup, and a pulse on what a Setup link pointed at.
(function (guide) {
  if (!guide || !guide.root) return;
  var root = guide.root;
  var KEY = 'clp-setup-return';

  function csrf() {
    var match = document.cookie.match(/(?:^|;\s*)clp_addons_csrf=([^;]+)/);
    return match ? match[1] : '';
  }

  function post(url, body) {
    return fetch(url, {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CLP-Addons-CSRF': csrf() },
      body: JSON.stringify(body),
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (reply) {
        if (!response.ok || !reply || reply.ok === false) throw new Error((reply && reply.error) || 'The request failed with ' + response.status);
        return reply;
      });
    });
  }

  function element(html) {
    var box = document.createElement('div');
    box.innerHTML = html;
    return box.firstElementChild;
  }

  // A hash already in the address fires no hashchange, so the page hears one anyway.
  function jump(hash) {
    if (location.hash !== hash) location.hash = hash;
    else window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL: location.href, newURL: location.href }));
  }

  function popup(html) {
    var dialog = element(html);
    if (!dialog || typeof dialog.showModal !== 'function') return;
    dialog.classList.add('is-entering');
    root.appendChild(dialog);
    var pages = Array.prototype.slice.call(dialog.querySelectorAll('[data-guide-page]'));

    function show() {
      pages.forEach(function (page, n) { page.hidden = n > 0; });
      var heading = pages[0].querySelector('.guide-title');
      dialog.setAttribute('aria-labelledby', heading.id);
      heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    }

    function fail(message) {
      var body = pages[0].querySelector('.guide-body');
      var error = body.querySelector('.guide-error');
      if (!error) {
        error = document.createElement('p');
        error.className = 'guide-error';
        error.setAttribute('role', 'alert');
        body.appendChild(error);
      }
      error.textContent = message;
      error.scrollIntoView({ block: 'nearest' });
    }

    // Closes only once root has kept the answer, so a failed one can be retried.
    // Then a page that listens catches up with an answer given here, and a link
    // followed from here goes on, both with the dialog gone.
    var busy = false;
    var changed = false;
    function finish(outcome, link, failed) {
      if (busy) return;
      busy = true;
      post('/addons/api/setup', { firstRun: outcome, release: dialog.dataset.release, user: dialog.dataset.user }).then(function () {
        if (dialog.open) dialog.close();
        dialog.remove();
        var go = function () {
          if (!link) return;
          if (link.origin !== location.origin || link.pathname.replace(/\/$/, '') !== location.pathname.replace(/\/$/, '')) location.assign(link.href);
          else if (link.hash) jump(link.hash);
        };
        var closed = new CustomEvent('clp-setup-guide-closed', { cancelable: true, detail: { changed: changed, go: go } });
        if (window.dispatchEvent(closed)) go();
      }, function (failure) {
        busy = false;
        if (failed) failed();
        fail(failure.message);
      });
    }

    // Usage sharing is answered, so its page offers only the way on.
    function settle(page) {
      var x = page.querySelector('.guide-x');
      if (x && pages.length < 2) {
        x.dataset.guideFinish = 'seen';
        x.setAttribute('aria-label', 'Close');
      }
      var on = document.createElement('button');
      on.className = 'btn btn-primary';
      on.type = 'button';
      on.setAttribute('data-guide-next', '');
      on.textContent = pages.length > 1 ? 'Next' : 'Close';
      page.querySelector('.guide-foot').replaceChildren(on);
      on.focus();
    }

    function next(page) {
      if (pages.length < 2) {
        finish('seen', null, function () { settle(page); });
        return;
      }
      page.remove();
      pages.shift();
      show();
    }

    dialog.addEventListener('cancel', function (event) {
      event.preventDefault();
      finish(pages[0].querySelector('.guide-x').dataset.guideFinish);
    });
    dialog.addEventListener('click', function (event) {
      var link = event.target.closest && event.target.closest('a[href]');
      if (link) {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        finish('seen', link);
        return;
      }
      var target = event.target.closest && event.target.closest('button');
      if (!target) return;
      var page = target.closest('[data-guide-page]');
      if (target.dataset.guideFinish) finish(target.dataset.guideFinish);
      else if (target.hasAttribute('data-guide-next')) next(page);
      else if (target.dataset.guideShare) {
        if (busy) return;
        busy = true;
        var chosen = target.dataset.guideShare === 'true';
        var choices = page.querySelectorAll('[data-guide-share]');
        Array.prototype.forEach.call(choices, function (button) { button.disabled = true; });
        post('/addons/api/usage-sharing', { enabled: chosen, first: true, release: dialog.dataset.release, user: dialog.dataset.user }).then(function (reply) {
          busy = false;
          changed = true;
          var saved = reply.data && reply.data.enabled;
          if (typeof saved !== 'boolean' || saved === chosen) return next(page);
          var note = document.createElement('p');
          note.className = 'guide-text';
          note.setAttribute('role', 'status');
          note.textContent = 'Another administrator already answered: usage ' + (saved ? 'is' : 'is not') + ' shared. You can change it at the bottom of Setup.';
          page.querySelector('.guide-body').appendChild(note);
          settle(page);
        }, function (failure) {
          busy = false;
          Array.prototype.forEach.call(choices, function (button) { button.disabled = false; });
          fail(failure.message);
        });
      }
    });
    dialog.showModal();
    show();
  }

  function bar(html) {
    var strip = element(html);
    if (!strip) return;
    strip.classList.add('is-entering');
    root.appendChild(strip);
    // The page keeps its last row clear of the bar.
    function reserve() {
      document.body.style.paddingBottom = strip.isConnected ? Math.ceil(strip.getBoundingClientRect().height) + 'px' : '';
    }
    reserve();
    window.addEventListener('resize', reserve);
    strip.addEventListener('click', function (event) {
      var target = event.target.closest && event.target.closest('a, button');
      if (!target) return;
      if (target.hasAttribute('data-guide-back') || target.hasAttribute('data-guide-close')) {
        try { sessionStorage.removeItem(KEY); } catch (error) {}
      }
      if (target.hasAttribute('data-guide-close')) {
        strip.remove();
        reserve();
      }
    });
  }

  // CloudPanel's pages have no anchors for their forms; a miss leaves the bar alone.
  var PANEL_TARGETS = {
    '/admin/settings': '[name$="[domainName]"]',
    '/admin/remote-backup': '[name$="[storageProvider]"]',
    '/security': guide.id === 'passkeys' ? '#clp-security-keys' : '.card',
  };

  function pulse() {
    var selector = PANEL_TARGETS[location.pathname];
    var target = null;
    try {
      if (selector) target = document.querySelector(selector);
      else if (location.hash.length > 1) target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    } catch (error) { target = null; }
    if (!target) return;
    var field = target.matches('input, select, textarea') ? target : null;
    var marked = field ? target.closest('.card') || target : target;
    if (!marked.getClientRects().length) return;
    if (!document.getElementById('clp-guide-pulse-style')) {
      var style = document.createElement('style');
      style.id = 'clp-guide-pulse-style';
      style.textContent = '.clp-guide-pulse { outline: 3px solid rgb(0 120 212 / 60%) !important; outline-offset: 3px !important;'
        + ' animation: clp-guide-ring 1.1s ease-out 2; }'
        + ' @keyframes clp-guide-ring { from { box-shadow: 0 0 0 0 rgb(0 120 212 / 45%); } to { box-shadow: 0 0 0 14px rgb(0 120 212 / 0%); } }'
        + ' @media (prefers-reduced-motion: reduce) { .clp-guide-pulse { animation: none; } }';
      document.head.appendChild(style);
    }
    var calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    marked.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    marked.classList.add('clp-guide-pulse');
    if (field) field.focus({ preventScroll: true });
    setTimeout(function () { marked.classList.remove('clp-guide-pulse'); }, 2600);
  }

  if (guide.bar) bar(guide.bar);
  if (guide.arrived) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(pulse, 150); }, { once: true });
    else setTimeout(pulse, 150);
  }
  if (guide.popup) popup(guide.popup);
})(window.__clpGuide);
