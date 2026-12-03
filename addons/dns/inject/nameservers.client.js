// A site's SSL/TLS page:
// 1. Passively shows pending Cloudflare nameservers to anyone who can open the
//    site via /api/site (even when delegated DNS access is Off).
// 2. When the signed-in user is an admin or holds delegated DNS Read / Site
//    Write access, upgrades the slot to a compact DNS & SSL readiness card
//    linking to the DNS site tab, with quick Sync DNS and Retry Let's Encrypt
//    actions when Site Write is granted.
(function () {
  var box = document.currentScript.previousElementSibling;
  if (!box || !box.hasAttribute('data-clp-dns-site')) return;
  // Written in by the server when the snippet is rendered, never read from the page.
  var addonUrl = DNS_ADDON_URL;
  var domain = box.getAttribute('data-domain') || '';
  var statusUrl = domain ? addonUrl + '/api/site?domain=' + encodeURIComponent(domain) : '';
  var upgraded = false;

  function renderPassive(data) {
    if (upgraded) return;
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
    upgraded = true;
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
      var tone = detail.status.tone === 'ok' ? 'bg-success' : detail.status.tone === 'bad' ? 'bg-danger' : detail.status.tone === 'warn' ? 'bg-warning text-dark' : 'bg-secondary';
      badge.className = 'badge ms-2 ' + tone;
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
            err.textContent = (reply && reply.error) || 'Request failed.';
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
          err.textContent = 'Request failed.';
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
    if (canWrite && detail.ssl && !detail.ssl.installed && detail.httpRole) {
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

    if (detail.status && detail.status.hint) {
      var hint = document.createElement('p');
      hint.className = 'text-muted small mb-0';
      hint.textContent = detail.status.hint;
      body.appendChild(hint);
    }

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

  // Passive nameserver notice for every viewer.
  if (statusUrl) {
    fetch(statusUrl, { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (reply) { if (reply && reply.ok) renderPassive(reply.data); })
      .catch(function () {});
  }

  // Delegated / admin DNS & SSL status card.
  if (domain) {
    fetch('/addons/api/my-access?domain=' + encodeURIComponent(domain), { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (reply) {
        var access = reply && reply.ok ? reply.data : null;
        if (!access || access.domainOwned === false) return;
        var level = access.admin ? 'write' : (access.grants && access.grants.dns) || 'off';
        if (level !== 'read' && level !== 'write') return;
        return fetch(addonUrl + '/api/site/detail?cached=1&domain=' + encodeURIComponent(domain), { credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (detailReply) {
            if (detailReply && detailReply.ok && detailReply.data) {
              renderCard(detailReply.data, level === 'write');
            }
          });
      })
      .catch(function () {});
  }
})();
