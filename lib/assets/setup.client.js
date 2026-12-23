// The Setup header link on an administrator's addon pages, and the Addons
// page's button that brings it back. The tab keeps the last state, so neither
// shifts the header before /addons/api/setup answers; what appears later fades in.
const CLP_SETUP_KEY = 'clp-setup-shown';
const CLP_SETUP_URL = '/addons/api/setup?header=1';

function clpSetupReveal(element, visible, animate) {
  if (!element) return;
  const appearing = visible && element.hidden;
  element.hidden = !visible;
  element.classList.toggle('clp-setup-enter', Boolean(animate && appearing));
}

function clpSetupShow(shown, attention, animate) {
  const chip = document.getElementById('clp-setup-chip');
  if (!chip) return;
  [chip, document.getElementById('clp-setup-nav')].forEach(function (link) {
    if (!link) return;
    clpSetupReveal(link, shown, animate);
    link.classList.toggle('clp-setup-attention', Boolean(attention));
  });
  clpSetupReveal(document.getElementById('clp-addons-setup-btn'), !shown, animate);
  try { sessionStorage.setItem(CLP_SETUP_KEY, shown ? (attention ? 'attention' : '1') : '0'); } catch (error) {}
}

function clpSetupForget() {
  ['clp-setup-chip', 'clp-setup-nav', 'clp-addons-setup-btn'].forEach(function (id) {
    const element = document.getElementById(id);
    if (element) element.hidden = true;
  });
  try { sessionStorage.removeItem(CLP_SETUP_KEY); } catch (error) {}
}

(function () {
  const chip = document.getElementById('clp-setup-chip');
  if (!chip) return;
  if (chip.getAttribute('aria-current') === 'page') return;
  clpGuide.start(false);
  let known = null;
  try {
    const user = chip.getAttribute('data-user');
    if (user) {
      const saved = JSON.parse(sessionStorage.getItem('clp-addons-badge') || 'null');
      if (!saved || saved.user !== user) sessionStorage.removeItem(CLP_SETUP_KEY);
      if (saved && saved.user !== user) sessionStorage.removeItem('clp-addons-badge');
    }
    known = sessionStorage.getItem(CLP_SETUP_KEY);
  } catch (error) {}
  if (known !== null) clpSetupShow(known !== '0', known === 'attention', false);
  fetch(CLP_SETUP_URL, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then(function (response) { return response.ok ? response.json().catch(function () { return null; }) : null; })
    .then(function (reply) {
      if (reply && reply.ok && reply.data) {
        clpGuide.badge(reply.data.badge || null);
        clpSetupShow(reply.data.show, reply.data.attention, true);
        if (reply.data.firstRun) clpGuide.start(true);
      }
      else {
        if (known !== null) clpSetupForget();
        clpGuide.badge(null);
      }
    })
    .catch(function () { if (known !== null) clpSetupForget(); });
})();
