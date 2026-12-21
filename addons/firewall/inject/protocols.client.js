// The Protocol field and column on CloudPanel's Firewall pages, and its rows for
// port 8443 while Panel access holds that port closed. Written for the
// panel's page, so plain ES5 with its own fetch. CloudPanel's own form posts
// nothing about a protocol: both forms tell Firewall the Port Range, Source
// and protocol they hold, then submit as CloudPanel's own form would.
(function () {
  var url = "ADDON_URL";
  var NAMES = { tcp: 'TCP', udp: 'UDP', both: 'TCP and UDP' };

  function csrf() {
    var read = function () {
      var match = document.cookie.match(/(?:^|;\s*)clp_addons_csrf=([^;]+)/);
      return match ? match[1] : null;
    };
    if (read()) return Promise.resolve(read());
    // A CloudPanel page sets no cookie of ours; this route hands one out.
    return fetch(url + '/api/session', { credentials: 'same-origin' }).then(function () {
      if (!read()) throw new Error('Firewall did not answer');
      return read();
    });
  }

  function call(path, body) {
    var ready = body ? csrf() : Promise.resolve(null);
    return ready.then(function (token) {
      var options = { credentials: 'same-origin', headers: { Accept: 'application/json' } };
      if (body) {
        options.method = 'POST';
        options.headers['Content-Type'] = 'application/json';
        options.headers['X-CLP-Addons-CSRF'] = token;
        options.body = JSON.stringify(body);
      }
      return fetch(url + path, options);
    }).then(function (response) {
      return response.json().catch(function () { return { ok: false, error: 'Firewall answered ' + response.status }; });
    }).then(function (reply) {
      if (!reply || reply.ok !== true) throw new Error((reply && reply.error) || 'Firewall did not answer');
      return reply;
    });
  }

  // A rule for 8443 while Panel access is locked: ufw has none of it, so the row
  // says who can use the port now, and leads to the setting that decides it.
  function holdRow(cell) {
    var row = cell.parentNode;
    var type = row.cells[0], source = row.cells[cell.cellIndex + 2], description = row.cells[cell.cellIndex + 3];
    var actions = row.querySelector('.table-actions');
    if (!source || !description || !actions || description === actions) return;
    row.className += ' clp-fw-held';
    type.textContent = 'HTTPS';
    source.title = source.textContent.trim() + ' once Panel access is Open';
    source.textContent = 'This server only';
    var tag = document.createElement('span');
    tag.className = 'clp-fw-held-tag';
    tag.textContent = 'Closed by Panel access';
    description.insertBefore(tag, description.firstChild);
    var link = document.createElement('a');
    link.href = url + '/#panel-gate-card';
    link.textContent = 'Manage';
    actions.textContent = '';
    actions.appendChild(link);
  }

  var heading = document.querySelector('th.clp-fw-protocol-heading');
  var cells = document.querySelectorAll('td[data-clp-fw-rule]');
  if (heading) {
    call('/api/protocols').then(function (reply) {
      var closed = reply.closed || [];
      Array.prototype.forEach.call(cells, function (cell) {
        if (closed.indexOf(Number(cell.getAttribute('data-clp-fw-rule'))) !== -1) holdRow(cell);
      });
      if (!reply.enabled) return;
      var protocols = reply.protocols || {};
      Array.prototype.forEach.call(cells, function (cell) {
        cell.textContent = NAMES[protocols[cell.getAttribute('data-clp-fw-rule')] || 'tcp'];
        cell.hidden = false;
      });
      heading.hidden = false;
    }).catch(function () {});
    return;
  }

  var field = document.getElementById('clp-fw-protocol');
  var form = field && field.closest('form');
  if (!form) return;
  var select = document.getElementById('clp-fw-protocol-select');
  var rule = Number(field.getAttribute('data-rule')) || undefined;
  var sent = false;

  function showError(text) {
    var box = document.getElementById('clp-fw-protocol-error');
    if (!box) {
      box = document.createElement('div');
      box.id = 'clp-fw-protocol-error';
      box.className = 'alert alert-danger';
      box.setAttribute('role', 'alert');
      form.parentNode.insertBefore(box, form);
    }
    box.textContent = text;
  }

  // Shown once Firewall answers with its Protocol switch on, so it never offers
  // TCP for a UDP rule; otherwise the form is CloudPanel's own.
  call('/api/protocols').then(function (reply) {
    if (!reply.enabled) return;
    select.value = (rule && (reply.protocols || {})[String(rule)]) || 'tcp';
    field.hidden = false;
  }).catch(function () {});

  document.addEventListener('submit', function (event) {
    if (event.target !== form || sent || field.hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var submitter = event.submitter || form.querySelector('button[type="submit"]');
    if (submitter) submitter.disabled = true;
    // Read now: this script runs before CloudPanel's Source field exists.
    var value = function (name) { var input = form.querySelector('input[id$="_' + name + '"]'); return input ? input.value : ''; };
    var body = { portRange: value('portRange'), source: value('source'), protocol: select.value, id: rule };
    call('/api/protocols/rule', body).then(function () {
      sent = true;
      if (submitter) submitter.disabled = false;
      if (form.requestSubmit) form.requestSubmit(submitter && submitter.form === form ? submitter : undefined); else form.submit();
    }, function (failure) {
      if (submitter) submitter.disabled = false;
      showError('The protocol could not be saved: ' + failure.message.replace(/\.?$/, '.') + ' Nothing was changed.');
    });
  }, true);
})();
