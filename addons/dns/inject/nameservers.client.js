// A site's SSL/TLS page:
// 1. An admin, or an account with delegated DNS Read / Site Write access, gets
//    a compact DNS & SSL readiness card linking to the DNS site tab, with quick
//    Sync DNS and Retry Let's Encrypt actions when Site Write is granted.
// 2. Anyone else who can open the site sees pending Cloudflare nameservers,
//    via /api/site.
(function () {
  var box = document.currentScript.previousElementSibling;
  if (!box || !box.hasAttribute('data-clp-dns-site')) return;
  // Written in by the server when the snippet is rendered, never read from the page.
  var addonUrl = DNS_ADDON_URL;
  var domain = box.getAttribute('data-domain') || '';

  function renderPassive(data) {
    if (!data || !data.zone || data.status === 'active' || !data.nameServers.length) return;
    box.textContent = '';
    var alert = document.createElement('div');
    alert.setAttribute('role', 'status');
    clpNameserverNotice(alert, data.zone, data.nameServers, {
      automatic: 'The Let’s Encrypt certificate is requested automatically once Cloudflare sees them.',
      manual: 'Once Cloudflare sees them, request a Let’s Encrypt certificate under Actions.',
    }[data.certificate] || '');
    box.appendChild(alert);
  }

  function csrfToken() {
    var m = document.cookie.match(/(?:^|;\s*)clp_addons_csrf=([^;]+)/);
    return m ? m[1] : '';
  }

  function ensureCsrf() {
    if (csrfToken()) return Promise.resolve(csrfToken());
    return fetch(addonUrl + '/api/session', { credentials: 'same-origin' })
      .then(function () { return csrfToken(); })
      .catch(function () { return ''; });
  }

  function renderCard(detail, canWrite) {
    box.textContent = '';
    if (!detail || !detail.connected) return;

    var card = document.createElement('div');
    card.className = 'card mb-3';
    card.setAttribute('data-clp-dns-ssl-card', '1');

    var header = document.createElement('div');
    header.className = 'card-header d-flex justify-content-between align-items-center flex-wrap gap-2';
    var titleWrap = document.createElement('div');
    var title = document.createElement('strong');
    title.textContent = 'DNS & SSL status';
    titleWrap.appendChild(title);
    if (detail.status && detail.status.label) {
      var badge = document.createElement('span');
      badge.className = 'ms-2';
      // Mixed with the page's own text colour, so it reads in both themes.
      badge.style.color = 'color-mix(in srgb, ' + ({ ok: '#198754', bad: '#dc3545', warn: '#d99000' }[detail.status.tone] || '#808080') + ' 60%, currentColor)';
      badge.textContent = detail.status.label;
      titleWrap.appendChild(badge);
    }
    header.appendChild(titleWrap);

    var actions = document.createElement('div');
    actions.className = 'd-flex align-items-center flex-wrap gap-2';

    var feedback = document.createElement('div');
    feedback.className = 'mt-2';
    feedback.setAttribute('role', 'status');

    function runAction(endpoint, btn, busyLabel) {
      var prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = busyLabel;
      feedback.textContent = '';
      ensureCsrf().then(function (token) {
        return fetch(addonUrl + endpoint, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-CLP-Addons-CSRF': token },
          body: JSON.stringify({ domain: domain }),
        });
      }).then(function (res) { return res.json(); })
        .then(function (reply) {
          if (!reply || !reply.ok) {
            var err = document.createElement('div');
            err.className = 'alert alert-danger mb-0';
            err.textContent = (reply && reply.error) || 'DNS did not answer. Reload the page and try again.';
            feedback.appendChild(err);
            btn.disabled = false;
            btn.textContent = prev;
            return;
          }
          if (reply.data) renderCard(reply.data, canWrite);
          var note = box.querySelector('[data-clp-dns-ssl-feedback]');
          if (note && reply.notice) {
            var ok = document.createElement('div');
            ok.className = 'alert alert-success mb-0';
            ok.textContent = reply.notice;
            note.appendChild(ok);
          }
        })
        .catch(function () {
          var err = document.createElement('div');
          err.className = 'alert alert-danger mb-0';
          err.textContent = 'DNS did not answer. Reload the page and try again.';
          feedback.appendChild(err);
          btn.disabled = false;
          btn.textContent = prev;
        });
    }

    if (canWrite && detail.managed && detail.automatic) {
      var syncBtn = document.createElement('button');
      syncBtn.type = 'button';
      syncBtn.className = 'btn btn-sm btn-primary';
      syncBtn.textContent = 'Sync DNS';
      syncBtn.addEventListener('click', function () { runAction('/api/site/sync', syncBtn, 'Syncing…'); });
      actions.appendChild(syncBtn);
    }
    if (canWrite && detail.ssl && (!detail.ssl.installed || detail.ssl.failing) && detail.httpRole) {
      var sslBtn = document.createElement('button');
      sslBtn.type = 'button';
      sslBtn.className = 'btn btn-sm btn-outline-primary';
      sslBtn.textContent = 'Retry Let\u2019s Encrypt';
      sslBtn.disabled = !detail.ssl.canRetry;
      if (!detail.ssl.canRetry && detail.readyReason) sslBtn.title = detail.readyReason;
      sslBtn.addEventListener('click', function () { runAction('/api/site/retry-ssl', sslBtn, 'Requesting…'); });
      actions.appendChild(sslBtn);
    }

    var openLink = document.createElement('a');
    openLink.className = 'btn btn-sm btn-gray';
    openLink.href = addonUrl + '?domain=' + encodeURIComponent(domain);
    openLink.textContent = 'Open DNS tab';
    actions.appendChild(openLink);

    header.appendChild(actions);
    card.appendChild(header);

    var body = document.createElement('div');
    body.className = 'card-body';

    var summary = document.createElement('p');
    summary.className = 'mb-1';
    var parts = [];
    parts.push('HTTP role: ' + (detail.httpRole || 'DNS-only'));
    parts.push('Mail role: ' + (detail.mailRole || 'None'));
    if (detail.zone) parts.push('Zone: ' + detail.zone.name + ' (' + detail.zone.status + ')');
    summary.textContent = parts.join(' \u00b7 ');
    body.appendChild(summary);

    [detail.status && detail.status.hint, detail.ssl && detail.ssl.note].forEach(function (text) {
      if (!text) return;
      var hint = document.createElement('p');
      hint.className = 'text-muted small mb-0';
      hint.textContent = text;
      body.appendChild(hint);
    });

    if (detail.zone && detail.zone.status !== 'active' && detail.zone.nameServers && detail.zone.nameServers.length) {
      var nsBox = document.createElement('div');
      nsBox.className = 'mt-2';
      clpNameserverNotice(nsBox, detail.zone.name, detail.zone.nameServers,
        detail.ssl && detail.ssl.installed ? '' : 'Once active, retry Let\u2019s Encrypt here or on the DNS tab.');
      body.appendChild(nsBox);
    }

    feedback.setAttribute('data-clp-dns-ssl-feedback', '1');
    body.appendChild(feedback);
    card.appendChild(body);
    box.appendChild(card);
  }

  function read(path) {
    return fetch(addonUrl + path + 'domain=' + encodeURIComponent(domain), { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (reply) { return reply && reply.ok && reply.data ? reply.data : null; })
      .catch(function () { return null; });
  }

  if (!domain) return;
  var granted = box.hasAttribute('data-admin') ? Promise.resolve('write') : clpMyAccess(domain).then(function (access) {
    if (!access || access.domainOwned === false) return 'off';
    return access.admin ? 'write' : (access.grants && access.grants.dns) || 'off';
  });
  granted.then(function (level) {
    if (level !== 'read' && level !== 'write') return null;
    return read('/api/site/detail?cached=1&').then(function (detail) {
      if (detail) renderCard(detail, level === 'write');
      return detail;
    });
  }).then(function (detail) {
    if (!detail) return read('/api/site?').then(renderPassive);
  }).catch(function () {});
})();
