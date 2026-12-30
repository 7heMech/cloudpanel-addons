let redirState = JSON.parse(CLP_ROOT.getElementById('redir-state')?.textContent || '{}');
let redirReviewToken = '';
let redirShown = '';
let redirOpened = '';
let redirFound = [];

function redirFindEntry(source) {
  return (redirState.redirects || []).find(function (candidate) { return candidate.source === source; });
}

function redirDialogError(dialog, message) { showDialogError(dialog, message, 'redir-dialog-error'); }
function redirOpen(id) { return openDialog(id, 'redir-dialog-error'); }

function redirPost(path, body, from) {
  return postWithReview(path, body, {
    rootId: 'redir-root',
    errorClass: 'redir-dialog-error',
    from: from,
    onState: function (data) { redirState = data; },
    onReview: redirShowReview,
  });
}

/** What `cfAfterTokenEdit` runs. */
function redirTokenCheck() {
  return {
    root: 'redir-root',
    read: function () { return sendJson('/api/check', {}); },
    paint: function (reply) {
      repaintView(CLP_ROOT.getElementById('redir-root'), reply.html);
      redirState = reply.data;
    },
  };
}

function redirShowReview(review, notice) {
  redirReviewToken = review.token || '';
  CLP_ROOT.getElementById('redir-review-heading').textContent = review.title;
  CLP_ROOT.getElementById('redir-review-text').textContent = (notice ? notice + ' ' : '') + review.text;
  const busyItems = review.sites.filter(function (plan) { return plan.changes.length || plan.problems.length; });
  const quiet = review.sites.length - busyItems.length;
  CLP_ROOT.getElementById('redir-review-sites').innerHTML = busyItems.map(function (plan) {
    return '<section class="redir-review-item"><h3>' + escHtml(plan.domain) + '</h3>' +
      planProblemsHtml(plan.problems, planTokenLink(plan.zone, redirState.connections, 'redirects')) + (plan.problems.length ? '' : planChangesHtml(plan.changes, 'redir')) + '</section>';
  }).join('') + (quiet ? '<p class="hint">' + plural(quiet, busyItems.length ? 'other redirect' : 'redirect') + ' already ' + (quiet === 1 ? 'matches' : 'match') + '.</p>' : '');
  const confirm = CLP_ROOT.getElementById('redir-review-confirm');
  confirm.textContent = review.confirmLabel;
  confirm.className = review.danger ? 'btn btn-danger' : 'btn btn-primary';
  confirm.hidden = review.blocked;
  redirOpen('redir-review-dialog');
}

function redirConfirm() {
  redirPost('/api/confirm', { token: redirReviewToken }, CLP_ROOT.getElementById('redir-review-dialog'));
}

async function redirCheck(button) {
  button.textContent = 'Checking…';
  if (await redirPost('/api/check', {})) announce('Checked.');
  else button.textContent = 'Check now';
}

function redirSetAutomatic(on) {
  redirPost('/api/automatic', { automatic: on });
}

// --- Add / edit / delete redirect ------------------------------------------

function redirSyncWhere() {
  const form = CLP_ROOT.getElementById('redir-edit-form');
  const redirect = redirFindEntry(redirShown);
  const zone = redirect && redirect.plan && redirect.plan.zone;
  const hasCf = (redirState.connections || []).length > 0;
  CLP_ROOT.getElementById('redir-where').textContent = form.elements.namedItem('mode').value === 'local'
    ? 'A stand-in site on this server serves it, with a Let\'s Encrypt certificate. Other DNS records are left alone.' +
      (zone && redirect.mode === 'local' ? ' Its Cloudflare rule is in the zone ' + zone.name + ' (' + zone.status + ') through ' + zone.connection + ', ' + zone.account + '.' : '')
    : zone
      ? 'Cloudflare serves it, in the zone ' + zone.name + ' (' + zone.status + ') through ' + zone.connection + ', ' + zone.account + '.' + (redirect.standIn ? ' Its stand-in site here goes once that works.' : '')
      : hasCf
        ? 'Cloudflare serves it with a Single Redirect rule when a connected zone holds the domain. Otherwise a stand-in site on this server does.'
        : 'A stand-in site on this server serves it, and gets a Let\'s Encrypt certificate once the domain points here.';
}

/** The window a row opens: what its last check found, then the redirect itself. */
function redirEdit(source) {
  const redirect = source ? redirFindEntry(source) : null;
  const form = CLP_ROOT.getElementById('redir-edit-form');
  redirShown = source;
  form.reset();
  const field = function (name) { return form.elements.namedItem(name); };
  field('source').value = redirect ? redirect.source : '';
  // The title names it, and it cannot be changed.
  CLP_ROOT.getElementById('redir-source').closest('.form-field').hidden = Boolean(redirect);
  field('target').value = redirect ? redirect.target : '';
  CLP_ROOT.getElementById('redir-target').closest('.form-field').classList.toggle('form-field-full', Boolean(redirect));
  field('status').value = String(redirect ? redirect.status : 301);
  field('mode').value = redirect && redirect.mode === 'local' ? 'local' : 'auto';
  field('keepPath').checked = redirect ? redirect.keepPath : true;
  field('keepQuery').checked = redirect ? redirect.keepQuery : true;
  const hasCf = (redirState.connections || []).length > 0;
  CLP_ROOT.getElementById('redir-mode-field').hidden = !hasCf && !(redirect && redirect.mode === 'local');
  CLP_ROOT.getElementById('redir-delete-btn').hidden = !redirect;
  const heading = CLP_ROOT.getElementById('redir-edit-heading');
  heading.textContent = redirect ? redirect.source : 'Add redirect';
  const badge = redirect && CLP_ROOT.querySelector('tr[data-redirect="' + CSS.escape(source) + '"] .badge');
  if (badge) heading.append(' ', badge.cloneNode(true));
  CLP_ROOT.getElementById('redir-detail-body').innerHTML = redirect ? redirDetailHtml(redirect) : '';
  redirSyncWhere();
  redirOpened = JSON.stringify(redirFields(form));
  redirOpen('redir-edit-dialog');
}

/** The redirect as the window has it now. */
function redirFields(form) {
  const field = function (name) { return form.elements.namedItem(name); };
  return {
    source: field('source').value.trim(),
    target: field('target').value.trim(),
    status: Number(field('status').value),
    mode: field('mode').value,
    keepPath: field('keepPath').checked,
    keepQuery: field('keepQuery').checked,
  };
}

/** What stands above the fields closes the window, which would drop what was typed in them. */
function redirUnsaved() {
  if (JSON.stringify(redirFields(CLP_ROOT.getElementById('redir-edit-form'))) === redirOpened) return false;
  redirDialogError(CLP_ROOT.getElementById('redir-edit-dialog'), 'Save your changes first, or cancel to drop them.');
  return true;
}

/** What needs a look, and what the next check changes. */
function redirDetailHtml(redirect) {
  const plan = redirect.plan;
  if (!plan) return '';
  let html = planProblemsHtml(plan.problems, planTokenLink(plan.zone, redirState.connections, 'redirects', true)) + nameserverNoticeHtml(plan.zone, REDIR_CLIPBOARD) +
    zoneChoiceHtml(plan.zoneChoices, 'redir-zone-choice', 'redirChooseZone()', 'redir');
  if (plan.problems.length) return html;
  const review = redirState.automatic && plan.held && (plan.replacedBy || plan.changes.length)
    ? '<div class="task-notice-action"><button class="btn" type="button" onclick="redirReviewHeld()">Review changes</button></div>' : '';
  if (plan.replacedBy) {
    html += '<div class="notice">CloudPanel has the site ' + escHtml(plan.replacedBy) + ', which replaces this redirect. ' +
      (!redirState.automatic ? 'Delete it, or turn on Automatic' + (plan.held ? ' and review it' : '') + ', to remove it.' : plan.held ? 'Nothing is removed until you review it. To keep the redirect, delete the site.' : 'The next check removes it.') + review + '</div>';
  } else if (plan.held) {
    html += '<div class="notice">Cloudflare connections changed, so moving this redirect waits until you ' +
      (redirState.automatic ? '' : 'turn on Automatic, then ') + 'review the changes below.' + review + '</div>';
  }
  if (plan.changes.length) {
    html += '<h3 class="redir-section">' + (redirState.automatic ? 'To change' : 'Differences, not changed until Redirects is Automatic') + '</h3>' +
      planChangesHtml(plan.changes, 'redir');
    if (redirState.automatic && !plan.held && plan.changes.some(function (change) { return change.action !== 'note'; })) {
      html += '<p class="hint">The next check makes these, within 15 minutes.</p>';
    }
  }
  return html;
}

function redirSave(event) {
  event.preventDefault();
  redirPost('/api/redirects', redirFields(event.currentTarget), CLP_ROOT.getElementById('redir-edit-dialog'));
}

function redirDelete() {
  const source = CLP_ROOT.getElementById('redir-edit-form').elements.namedItem('source').value;
  CLP_ROOT.getElementById('redir-edit-dialog').close();
  redirPost('/api/redirects/delete', { source: source });
}

function redirReviewHeld() {
  if (redirUnsaved()) return;
  redirPost('/api/redirects/review', { source: redirShown }, CLP_ROOT.getElementById('redir-edit-dialog'));
}

async function redirChooseZone() {
  if (redirUnsaved()) return;
  const redirect = redirFindEntry(redirShown);
  const choice = CLP_ROOT.getElementById('redir-zone-choice').value.split('/');
  await redirPost('/api/zone', {
    zone: redirect.plan.zoneChoices[0].zone,
    connectionId: choice[0],
    zoneId: choice[1],
  }, CLP_ROOT.getElementById('redir-edit-dialog'));
}

// --- Find & take over in Cloudflare ----------------------------------------

async function redirFind(button) {
  const label = button.textContent;
  button.textContent = 'Reading Cloudflare…';
  const reply = await redirPost('/api/redirects/find', {});
  button.textContent = label;
  if (reply && reply.data && reply.data.found) redirShowFound(reply.data.found);
}

/** Opens on the first redirect's box, as a phone hides the head of the table with Select all. */
function redirShowFound(found) {
  redirFound = found.redirects;
  // A note names no connection, so only the one there is can be offered.
  const connections = redirState.connections || [];
  const notes = planProblemsHtml(found.notes, connections.length === 1 ? planTokenLink({ connectionId: connections[0].id }, connections, 'redirects') : '');
  CLP_ROOT.getElementById('redir-found-body').innerHTML = notes + (redirFound.length
    ? '<div class="table-scroll"><table class="fleet-table redir-found-table"><thead><tr><th class="site-select"><input type="checkbox" checked aria-label="Select all" onchange="redirSelectFound(this.checked)"></th>' +
      '<th>Domain</th><th>Redirects to</th><th>Status</th><th>Keep path</th></tr></thead><tbody>' + redirFound.map(function (redirect, index) {
        return '<tr><td class="site-select"><input type="checkbox" name="take" value="' + index + '" checked' + (index ? '' : ' autofocus') + ' aria-label="Take over ' + escHtml(redirect.source) + '"></td>' +
          '<td class="site-cell"><strong>' + escHtml(redirect.source) + '</strong>' + (redirect.source === redirect.zone ? '<span class="hint">and www</span>' : '') + '</td>' +
          '<td data-label="Redirects to" class="redir-change-detail">' + escHtml(redirect.target) + '</td>' +
          '<td data-label="Status">' + redirect.status + '</td>' +
          '<td data-label="Keep path"><label class="switch"><input type="checkbox" name="keepPath" data-index="' + index + '"' + (redirect.keepPath ? ' checked' : '') +
          ' aria-label="Keep the path for ' + escHtml(redirect.source) + '"><span></span></label></td></tr>';
      }).join('') + '</tbody></table></div>'
    : '<div class="empty">No whole-domain redirect rules are waiting to be taken over.</div>');
  CLP_ROOT.getElementById('redir-found-submit').hidden = !redirFound.length;
  redirOpen('redir-found-dialog');
}

function redirSelectFound(on) {
  CLP_ROOT.querySelectorAll('#redir-found-body input[name="take"]').forEach(function (box) { box.checked = on; });
}

function redirTakeOver(event) {
  event.preventDefault();
  const body = CLP_ROOT.getElementById('redir-found-body');
  const chosen = Array.from(body.querySelectorAll('input[name="take"]:checked')).map(function (box) {
    const redirect = redirFound[Number(box.value)];
    const keepPath = body.querySelector('input[name="keepPath"][data-index="' + box.value + '"]').checked;
    return { source: redirect.source, target: redirect.target, status: redirect.status, keepPath: keepPath, keepQuery: redirect.keepQuery };
  });
  if (!chosen.length) return redirDialogError(CLP_ROOT.getElementById('redir-found-dialog'), 'Select at least one redirect.');
  redirPost('/api/redirects/take-over', { redirects: chosen }, CLP_ROOT.getElementById('redir-found-dialog'));
}

// --- Shared Cloudflare connections -----------------------------------------

function redirEditConnection(id) {
  const connection = id ? (redirState.connections || []).find(function (candidate) { return candidate.id === id; }) : null;
  const filled = cfFillConnectionDialog('redir-cf', {
    id: id,
    connection: connection,
    serverIps: redirState.serverIps,
  });
  if (!filled) return;
  redirOpen('redir-cf-connection-dialog');
}

function redirSaveConnection(event) {
  event.preventDefault();
  const form = event.currentTarget;
  redirPost('/api/connections', {
    id: form.elements.namedItem('id').value || null,
    label: form.elements.namedItem('label').value,
    token: form.elements.namedItem('token').value,
  }, CLP_ROOT.getElementById('redir-cf-connection-dialog'));
}

async function redirRemoveConnection(id) {
  const connection = (redirState.connections || []).find(function (candidate) { return candidate.id === id; });
  const accepted = await confirmAction({
    title: 'Remove ' + (connection ? connection.label : id) + '?',
    text: 'DNS and Firewall lose it too. Redirects using it wait for your review before they change.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (accepted) redirPost('/api/connections/remove', { id: id });
}
