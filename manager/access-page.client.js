function accessSnapshot() {
  const roles = { ROLE_SITE_MANAGER: {}, ROLE_USER: {} };
  CLP_ROOT.querySelectorAll('select[data-role-grant]').forEach(function (el) {
    const role = el.getAttribute('data-role-grant');
    const addon = el.getAttribute('data-addon');
    if (role && addon && roles[role]) roles[role][addon] = el.value;
  });
  // Stager is never delegatable to ROLE_USER; keep it explicitly off in the payload.
  roles.ROLE_USER.stager = 'off';

  const users = Object.create(null);
  CLP_ROOT.querySelectorAll('select[data-user-override]').forEach(function (el) {
    const user = el.getAttribute('data-user-override');
    const addon = el.getAttribute('data-addon');
    if (!user || !addon || !el.value) return;
    if (!Object.prototype.hasOwnProperty.call(users, user)) users[user] = Object.create(null);
    users[user][addon] = el.value;
  });
  return { version: 1, roles: roles, users: users };
}

let accessBaseline = '';

function initAccessPage() {
  if (!CLP_ROOT.getElementById('access-page-root')) return;
  accessBaseline = JSON.stringify(accessSnapshot());
  syncAccessDirty();
  syncAccessDetailsToggle();
  filterAccessUsers();
}

function syncAccessDetailsToggle() {
  const details = Array.from(CLP_ROOT.querySelectorAll('details.access-actions-detail'));
  const btn = CLP_ROOT.querySelector('[data-access-toggle-details]');
  if (!btn || !details.length) return;
  const allOpen = details.every(function (el) { return el.open; });
  btn.textContent = allOpen ? 'Hide action details' : 'Show action details';
  btn.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
}

function toggleAllAccessDetails() {
  const details = Array.from(CLP_ROOT.querySelectorAll('details.access-actions-detail'));
  if (!details.length) return;
  const openNext = !details.every(function (el) { return el.open; });
  details.forEach(function (el) { el.open = openNext; });
  syncAccessDetailsToggle();
}

function syncAccessDirty() {
  const root = CLP_ROOT.getElementById('access-page-root');
  const damaged = Boolean(root && root.getAttribute('data-access-damaged') === '1');
  const dirty = JSON.stringify(accessSnapshot()) !== accessBaseline;
  CLP_ROOT.querySelectorAll('[data-access-save]').forEach(function (btn) {
    btn.disabled = !(dirty || damaged);
  });
  CLP_ROOT.querySelectorAll('[data-access-dirty-note]').forEach(function (note) {
    note.classList.toggle('is-dirty', dirty || damaged);
    if (dirty) note.textContent = 'You have unsaved changes.';
    else if (damaged) note.textContent = 'Save these settings to replace the damaged access policy file.';
    else note.textContent = note.closest('.access-users-save')
      ? 'Per-user overrides can raise or lower a user\'s role default, including setting Off.'
      : 'Changes take effect immediately on save.';
  });
}

// Lists the sites to preview when a user's card is first opened.
function fillAccessSites(inspector) {
  const select = inspector.open && inspector.querySelector('select[name="domain"]');
  if (!select || select.options.length) return;
  const assigned = select.hasAttribute('data-assigned') ? select.getAttribute('data-assigned').split(' ') : null;
  JSON.parse(CLP_ROOT.getElementById('access-sites').textContent).forEach(function (domain) {
    const owned = !assigned || assigned.indexOf(domain.toLowerCase()) !== -1;
    select.add(new Option(owned ? domain : domain + ' (not assigned)', domain));
  });
}

function filterAccessUsers() {
  const input = CLP_ROOT.getElementById('access-user-find');
  const cards = CLP_ROOT.querySelectorAll('[data-access-user]');
  if (!input || !cards.length) return;
  const terms = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let visible = 0;
  cards.forEach(function (card) {
    const hay = card.getAttribute('data-find') || '';
    const match = terms.every(function (term) { return hay.indexOf(term) !== -1; });
    card.hidden = !match;
    if (match) visible++;
  });
  const none = CLP_ROOT.getElementById('access-user-none');
  if (none) none.hidden = visible > 0;
}

async function saveAccessPolicy() {
  clearNotice();
  busy(true);
  try {
    const reply = await sendJson('/api/access', accessSnapshot());
    const root = CLP_ROOT.getElementById('access-page-root');
    if (reply.html && root) {
      root.removeAttribute('data-access-damaged');
      repaintView(root, reply.html);
      initAccessPage();
    } else {
      if (root) root.removeAttribute('data-access-damaged');
      accessBaseline = JSON.stringify(accessSnapshot());
      syncAccessDirty();
    }
    notify('Delegated access policy saved.', 'ok');
  } catch (error) {
    notify('Could not save delegated access: ' + error.message, 'error');
  } finally {
    busy(false);
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initAccessPage);
else initAccessPage();

// The preview form navigates itself: the page's CSP has form-action 'none'.
function openAccessPreview(event) {
  event.preventDefault();
  const form = event.target;
  const field = function (name) {
    const el = form.querySelector('[name="' + name + '"]');
    return el ? el.value : '';
  };
  window.location.assign('/addons/access/preview?user=' + encodeURIComponent(field('user'))
    + '&addon=' + encodeURIComponent(field('addon'))
    + '&domain=' + encodeURIComponent(field('domain')));
  return false;
}
