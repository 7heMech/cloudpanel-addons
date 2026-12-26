// Browsers refuse WebAuthn on an IP address, so the first setup step is done
// only on a hostname. A key works only at the address it was added on, so the
// ones from another address say which.
function paintAddresses() {
  const step = CLP_ROOT.getElementById('sk-step-address');
  if (step) step.classList.toggle('done', !/^[\d.]+$|^\[/.test(location.hostname) && window.isSecureContext);
  for (const host of CLP_ROOT.querySelectorAll('.sk-host')) host.hidden = host.dataset.host === location.host;
}
paintAddresses();

function filterKeys() {
  const find = CLP_ROOT.getElementById('sk-find').value.trim().toLowerCase();
  const show = CLP_ROOT.getElementById('sk-show').value;
  let keys = 0;
  let users = 0;
  for (const group of CLP_ROOT.querySelectorAll('.sk-group')) {
    let shown = 0;
    for (const row of group.querySelectorAll('.sk-key')) {
      const visible = (!find || row.dataset.find.includes(find))
        && (show === 'all'
          || (show === 'stale' && row.classList.contains('is-stale'))
          || (show === 'synced' && row.hasAttribute('data-synced'))
          || (show === 'blocked' && row.hasAttribute('data-blocked')));
      row.hidden = !visible;
      if (visible) shown++;
    }
    group.hidden = shown === 0;
    keys += shown;
    if (shown) users++;
  }
  const summary = CLP_ROOT.getElementById('sk-summary');
  const filtered = find || show !== 'all';
  summary.textContent = filtered
    ? keys + ' key' + (keys === 1 ? '' : 's') + ' for ' + users + ' user' + (users === 1 ? '' : 's') + ' shown'
    : summary.dataset.all;
  CLP_ROOT.getElementById('sk-none').hidden = keys > 0;
  const elsewhere = CLP_ROOT.getElementById('sk-elsewhere');
  if (elsewhere) elsewhere.hidden = keys === 0 || elsewhere.dataset.host === location.host;
}

async function skPost(path, body, done, onError) {
  busy(true);
  try {
    const reply = await sendJson(path, body);
    repaintView(CLP_ROOT.getElementById('clp-content'), reply.html);
    paintAddresses();
    notify(done, 'ok');
  } catch (error) {
    if (onError) onError();
    notify(error.message, 'error');
  } finally {
    busy(false);
  }
}

function saveSettings(input) {
  const roles = ['ROLE_ADMIN', 'ROLE_SITE_MANAGER', 'ROLE_USER'].filter(function (role) {
    return CLP_ROOT.getElementById('role-' + role).checked;
  });
  return skPost('/api/settings', { roles: roles, syncedPasskeys: CLP_ROOT.getElementById('synced-passkeys').checked },
    'Settings saved.', function () { input.checked = !input.checked; });
}

async function revokeKey(button) {
  const user = button.dataset.user;
  const agreed = await confirmAction({
    title: 'Remove security key?',
    text: user + ' will no longer be able to sign in with "' + button.dataset.name + '". Their password still works.',
    confirmLabel: 'Remove key',
    danger: true,
  });
  if (agreed) return skPost('/api/revoke', { user: user, id: button.dataset.id }, 'Key removed.');
}
