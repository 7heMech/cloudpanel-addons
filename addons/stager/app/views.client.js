// expandTarget is prepended by views.ts from expand-target.client.js, a copy
// of the one the route uses. It only labels the preview: the form sends what
// was typed, and the route expands it, so the copy never decides the site.

function previewTarget() {
  const input = document.getElementById('target');
  const source = document.getElementById('source-domain').value;
  const out = document.getElementById('target-preview');
  const full = expandTarget(input.value, source);
  out.textContent = full ? 'Will create ' + full : 'A label such as stg becomes ' + expandTarget('stg', source);
}

async function startClone() {
  const source = document.getElementById('source-domain').value;
  const target = document.getElementById('target').value.trim();
  const tls = document.getElementById('tls').checked;
  if (!target) { notify('Enter a hostname for the staging site.', 'error'); return false; }
  const payload = { source: source, target: target, tls: tls };
  // Present only when the source is an Instatic site.
  const email = document.getElementById('instatic-email');
  if (email) {
    const password = document.getElementById('instatic-password');
    const code = document.getElementById('instatic-mfa');
    if (!email.value || !password.value) {
      notify('Enter the source instance admin email and password.', 'error');
      return false;
    }
    payload.instaticEmail = email.value;
    payload.instaticPassword = password.value;
    if (code && code.value) payload.mfaCode = code.value;
  }
  busy(true);
  try {
    const body = await sendJson('/api/clones', payload);
    location.href = CLP_BASE + '/jobs/' + encodeURIComponent(body.data.job);
  } catch (e) {
    busy(false);
    notify('Could not start the clone: ' + e.message, 'error');
  }
  return false;
}

async function startPromote(form) {
  const live = form.dataset.live;
  const fields = {};
  const ids = {
    instaticEmail: 'promote-src-email', instaticPassword: 'promote-src-password', mfaCode: 'promote-src-mfa',
    liveEmail: 'promote-dst-email', livePassword: 'promote-dst-password', liveMfaCode: 'promote-dst-mfa',
  };
  for (const key in ids) {
    const el = document.getElementById(ids[key]);
    if (el) fields[key] = el.value;
  }
  const needsCredentials = document.getElementById('promote-src-email');
  if (needsCredentials && (!fields.instaticEmail || !fields.instaticPassword || !fields.liveEmail || !fields.livePassword)) {
    notify('Enter the admin email and password for both instances.', 'error');
    return false;
  }
  const agreed = await confirmAction({
    title: 'Promote ' + form.dataset.staging + ' to ' + live + '?',
    text: live + ' serves the replaced files from the moment the switch completes.',
    typed: live,
    confirmLabel: 'Promote',
    danger: true,
  });
  if (!agreed) return false;
  busy(true);
  try {
    const payload = { job: form.dataset.job };
    for (const key in fields) { if (fields[key]) payload[key] = fields[key]; }
    const body = await sendJson('/api/promotions', payload);
    location.href = CLP_BASE + '/jobs/' + encodeURIComponent(body.data.job);
  } catch (e) {
    busy(false);
    notify('Could not start the promote: ' + e.message, 'error');
  }
  return false;
}

async function setCopyMail(button) {
  const domain = button.dataset.domain;
  const held = button.dataset.hold === 'yes';
  if (!held) {
    const agreed = await confirmAction({
      title: 'Let ' + domain + ' send mail?',
      text: 'Its database holds the live site\'s customers, so orders, reminders and newsletters it sends can reach them.',
      confirmLabel: 'Let it send',
      danger: true,
    });
    if (!agreed) return;
  }
  busy(true);
  try {
    const reply = await sendJson('/api/mail', { domain: domain, held: held });
    const card = CLP_ROOT.getElementById('stager-mail');
    repaintView(card, reply.html);
    // Without a button, SMTP Relay decides for it now, and may discard it still.
    const now = Array.prototype.find.call(card.querySelectorAll('[data-hold]'), function (each) { return each.dataset.domain === domain; });
    notify(held ? domain + '\'s mail is held' : now ? domain + ' can send mail' : 'Stager no longer holds ' + domain + '\'s mail; SMTP Relay decides where it goes', 'ok');
  } catch (e) {
    notify('Could not change ' + domain + '\'s mail: ' + e.message, 'error');
  } finally {
    busy(false);
  }
}

// The shell puts this script after <main>, so an inline call in the markup
// would run before these functions exist.
function initStager() {
  if (document.getElementById('target')) previewTarget();
  const watch = document.getElementById('job-watch');
  if (watch) watchJob(watch.getAttribute('data-job'));
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initStager);
} else {
  initStager();
}
