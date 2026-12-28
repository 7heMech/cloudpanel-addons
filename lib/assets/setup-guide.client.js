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
    // One that hangs must not hold the pop-up open. By hand, as AbortSignal.timeout
    // is newer than the dialogs the pop-up needs, and nothing else aborts this.
    var late = new AbortController();
    setTimeout(function () { late.abort(); }, 20000);
    return fetch(url, {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CLP-Addons-CSRF': csrf() },
      body: JSON.stringify(body),
      signal: late.signal,
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (reply) {
        if (!response.ok || !reply || reply.ok === false) throw new Error((reply && reply.error) || 'the server could not do this (error ' + response.status + ')');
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

  // Usage sharing first while nobody has answered it, then the guides or what an
  // update changed. A page without a close button is left only by its own
  // buttons. Both steps are saved with the last one's answer, so a reload in
  // between has answered neither and shows both again.
  function popup(html) {
    var dialog = element(html);
    if (!dialog || typeof dialog.showModal !== 'function') return;
    dialog.classList.add('is-entering');
    root.appendChild(dialog);
    var pages = Array.prototype.slice.call(dialog.querySelectorAll('[data-guide-page]'));
    var share;
    var busy = false;
    var saved = null;

    function closable() { return Boolean(pages[0].querySelector('.guide-x')); }

    function show() {
      pages.forEach(function (page, n) { page.hidden = n > 0; });
      var heading = pages[0].querySelector('.guide-title');
      dialog.setAttribute('aria-labelledby', heading.id);
      // Without it a browser closes on a second Esc whatever the page says.
      dialog.setAttribute('closedby', closable() ? 'closerequest' : 'none');
      heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    }

    function note(role, className, text) {
      var body = pages[0].querySelector('.guide-body');
      var line = body.querySelector('.guide-said');
      if (!line) {
        line = document.createElement('p');
        body.appendChild(line);
      }
      line.className = 'guide-said ' + className;
      line.setAttribute('role', role);
      line.textContent = text;
      line.scrollIntoView({ block: 'nearest' });
    }

    function button(label, attribute) {
      var made = document.createElement('button');
      made.className = 'btn';
      made.type = 'button';
      made.setAttribute(attribute, '');
      made.textContent = label;
      return made;
    }

    function dismiss() { return dialog.querySelector('[data-guide-dismiss]'); }

    // Nothing here may trap anyone: what cannot be saved can be tried again, or closed until the next page asks.
    function fail(failure) {
      if (!dialog.open) dialog.showModal();
      // The button first: it takes room from the page, whose last line is then scrolled to.
      var foot = pages[0].querySelector('.guide-foot');
      if (dismiss()) dismiss().disabled = false;
      else foot.insertBefore(button('Close for now', 'data-guide-dismiss'), foot.firstChild);
      note('alert', 'guide-error', (failure.name === 'AbortError' ? 'The server did not answer in time.' : 'This could not be saved: ' + failure.message.replace(/\.?$/, '.'))
        + ' You can try again, or close this for now.');
    }

    // A page that listens catches up with an answer given here, and a link
    // followed from here goes on, both with the dialog gone.
    function leave(link, changed) {
      if (dialog.open) dialog.close();
      dialog.remove();
      var go = function () {
        if (!link) return;
        if (link.origin !== location.origin || link.pathname.replace(/\/$/, '') !== location.pathname.replace(/\/$/, '')) location.assign(link.href);
        else if (link.hash) jump(link.hash);
      };
      var closed = new CustomEvent('clp-setup-guide-closed', { cancelable: true, detail: { changed: changed, go: go } });
      if (window.dispatchEvent(closed)) go();
    }

    // Closes only once root has kept the answer, so a failed one can be retried.
    function finish(link, start) {
      if (saved) return saved();
      if (busy) return;
      busy = true;
      // Root may keep the answer on its way, so there is no closing without one until it is known.
      if (dismiss()) dismiss().disabled = true;
      var body = { firstRun: 'seen', release: dialog.dataset.release, user: dialog.dataset.user };
      if (share !== undefined) body.share = share;
      if (start) body.start = start;
      post('/addons/api/setup', body).then(function (reply) {
        busy = false;
        saved = function () { leave(link, share !== undefined); };
        var kept = reply.data && reply.data.sharing;
        if (share === undefined || typeof kept !== 'boolean' || kept === share) return saved();
        note('status', 'guide-text', 'Another administrator already answered the first step: usage ' + (kept ? 'is' : 'is not') + ' shared. You can change it at the bottom of Setup.');
        var on = button('Continue', 'data-guide-finish');
        pages[0].querySelector('.guide-foot').replaceChildren(on);
        on.focus();
      }, function (failure) {
        busy = false;
        fail(failure);
      });
    }

    function picked() {
      return Array.prototype.filter.call(dialog.querySelectorAll('[data-guide-pick]'), function (box) { return box.checked; })
        .map(function (box) { return box.dataset.guidePick; });
    }

    dialog.addEventListener('cancel', function (event) {
      event.preventDefault();
      if (closable()) finish();
    });
    dialog.addEventListener('close', function () {
      if (!dialog.isConnected || closable()) return;
      dialog.showModal();
      show();
    });
    // Tab goes round inside; by itself it would step out to the page behind once a round.
    dialog.addEventListener('keydown', function (event) {
      if (event.key !== 'Tab') return;
      var stops = Array.prototype.filter.call(pages[0].querySelectorAll('a[href], button, input, summary'), function (stop) { return !stop.disabled; });
      var at = stops.indexOf(root.activeElement);
      if (event.shiftKey ? at > 0 : at < stops.length - 1) return;
      event.preventDefault();
      stops[event.shiftKey ? stops.length - 1 : 0].focus();
    });
    dialog.addEventListener('change', function () {
      var start = dialog.querySelector('[data-guide-start]');
      if (start) start.disabled = !picked().length;
    });
    dialog.addEventListener('click', function (event) {
      var link = event.target.closest && event.target.closest('a[href]');
      if (link) {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        finish(link);
        return;
      }
      var target = event.target.closest && event.target.closest('button');
      // A double click on one step would answer the next one, whose buttons are in the same place.
      if (!target || event.detail > 1) return;
      if (target.hasAttribute('data-guide-dismiss')) leave(null, false);
      else if (target.hasAttribute('data-guide-finish')) finish();
      else if (target.dataset.guideStart) finish(new URL(target.dataset.guideStart, location.origin), picked());
      else if (target.dataset.guideShare) {
        share = target.dataset.guideShare === 'true';
        pages.shift().remove();
        show();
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
      var space = strip.isConnected ? Math.ceil(strip.getBoundingClientRect().height) + 'px' : '';
      document.body.style.paddingBottom = space;
      // For what a page keeps at the bottom of the screen itself.
      document.body.style.setProperty('--guide-bar', space);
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
        var footerOff = document.getElementById('clp-setup-bar-style');
        if (footerOff) footerOff.remove();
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
