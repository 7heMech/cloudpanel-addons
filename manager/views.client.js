
function managerJobCard(source, key, standalone) {
  const fromSource = source && typeof source.closest === 'function'
    ? source.closest('[data-manager-job-card]')
    : null;
  if (fromSource) return fromSource;
  if (!key) return null;
  const owner = Array.from(CLP_ROOT.querySelectorAll('[data-manager-job-card]')).find(function (candidate) {
    return candidate.getAttribute('data-manager-job-card') === key;
  }) || null;
  if (owner || !standalone) return owner;

  const card = document.createElement('article');
  card.className = 'card';
  card.setAttribute('data-manager-job-card', key);
  // Where the server puts a job no card claims: under the heading, above the cards.
  const heading = CLP_ROOT.querySelector('.page-lead, .page-heading') || CLP_ROOT.querySelector('#clp-content h1');
  heading.parentNode.insertBefore(card, heading.nextSibling);
  return card;
}

function describeManagerJob(job) {
  if (!job) return 'Working';
  if (job.kind === 'update') return 'Updating clp-addons';
  const count = (job.addons || []).length;
  return (job.kind === 'disable' ? 'Disabling ' : 'Enabling ') + (job.addon || (count ? count + ' addons' : 'an addon'));
}

function showJob(title, card) {
  if (!card) return;
  let status = card.querySelector('[data-manager-job-status]');
  if (!status) {
    status = document.createElement('div');
    status.className = 'manager-job-status';
    status.setAttribute('data-manager-job-status', '');
    status.setAttribute('aria-live', 'polite');
    status.innerHTML = '<div class="job-summary">' +
      '<strong id="job-title"></strong>' +
      '<span class="badge state-queued" id="job-state">Queued</span>' +
      '</div>' +
      '<p class="step" id="job-step">Starting…</p>' +
      '<details class="job-log-details"><summary>Output</summary><pre id="job-log">(no output yet)</pre></details>';
    card.appendChild(status);
  }
  status.hidden = false;
  const heading = status.querySelector('#job-title');
  if (heading && title) heading.textContent = title;
  const state = status.querySelector('#job-state');
  if (state) {
    state.textContent = 'Queued';
    state.className = 'badge state-queued';
  }
  const step = status.querySelector('#job-step');
  if (step) step.textContent = 'Starting…';
}

// Every one of these restarts the manager, so the reply we are waiting for is
// only ever a job id: the outcome arrives through the job record, which
// survives the restart that kills this page's connection.
async function startManagerJob(path, title, source, key) {
  const card = managerJobCard(source, key);
  busy(true);
  try {
    const res = await call(path, { method: 'POST' });
    const id = res.data && res.data.jobId;
    if (!id) throw new Error('the manager did not start a job');
    // A duplicate request follows the job that is already running, on its own card.
    const existing = res.data.existing === true;
    const running = existing ? res.data.job : null;
    const jobKey = running && running.kind === 'update' ? 'update' : (running && running.addon) || 'manager-job';
    const jobCard = existing ? managerJobCard(null, jobKey, true) : card;
    showJob(existing ? describeManagerJob(running) : title, jobCard);
    watchJob(id, jobCard, managerJobFinished);
  } catch (err) {
    busy(false);
    // In the page rather than in a modal the browser owns, which would cover
    // the card it is talking about and lose it on dismissal.
    notify(err.message, 'error');
  }
}

// A successful update replaces this page's script and styles.
async function managerJobFinished(job) {
  if (job && job.kind === 'update' && job.state === 'done') {
    location.reload();
    return;
  }
  const setup = CLP_ROOT.getElementById('setup-page-root');
  // Setup draws itself anew, as its buttons are bound to a part of the page a repaint replaces.
  const shown = await (setup
    ? setupRefresh(null, true).then(function () {
      // A failed job's card stays, with the log that says why.
      if (job && job.state === 'done') CLP_ROOT.querySelectorAll('[data-manager-job-card]').forEach(function (card) { card.remove(); });
      return true;
    }, function (error) { notify(error.message, 'error'); return false; })
    : repaintPage());
  if (typeof addonsRepainted === 'function') (shown ? addonsRepainted : addonsNotRepainted)(job);
  showBadge();
  // What needs action or is left to do can depend on the addon too, which only the server knows.
  clpGuide.refresh();
  if (shown && job) reportManagerJob(job, Boolean(setup));
}

const listNames = (names) => new Intl.ListFormat('en').format(names);

// The Addons page's own notice has the reasons and what to check, so a message
// there only sends the eye to it, and only while it is out of view. In view it
// is read out, as it comes with the rest of the page.
function reportManagerJob(job, elsewhere) {
  const names = listNames((job.addons || []).filter((addon) => addon.state === 'done').map((addon) => addon.title));
  const notice = CLP_ROOT.getElementById('job-failure');
  if (job.state !== 'done') {
    if (notice && notice.getBoundingClientRect().bottom > 0) {
      announce(Array.from(notice.querySelectorAll('p, li'), (part) => part.textContent).join(' '), true);
      return;
    }
    notify(describeManagerJob(job) + ' failed' + (job.state === 'partial' ? ' in part. ' : '. ')
      + (elsewhere || !notice ? job.error || job.step : 'See why at the top of the page.'), 'error');
    return;
  }
  const done = names ? (job.kind === 'disable' ? 'Disabled ' : 'Enabled ') + names + '.' : describeManagerJob(job) + ' finished.';
  if (job.warnings && job.warnings.length) notify(done + ' See what to check ' + (elsewhere ? 'on the Addons page.' : 'at the top of the page.'), 'warn');
  else if (!elsewhere && job.addons && job.addons.every((addon) => addonInView(addon.name))) announce(done);
  else notify(done, 'ok');
}

/** Its row is ringed once it changed, which says it where the row can be seen. */
function addonInView(name) {
  const row = CLP_ROOT.getElementById('addon-' + name);
  const box = row && row.getBoundingClientRect();
  return Boolean(box && box.height && box.top >= 0 && box.bottom <= window.innerHeight);
}

function updateNow(source) {
  startManagerJob('/api/update', 'Updating clp-addons', source, 'update');
}

// A failure is worth showing once; the dismissal is remembered per browser, by
// job id, so the server need not record who has read it.
function dismissFailure(id) {
  try { localStorage.setItem('clp-addons-seen-job', id); } catch (e) {}
  const alertBox = document.getElementById('job-failure');
  if (alertBox) alertBox.remove();
  if (typeof forgetFailed === 'function') forgetFailed();
}

(function () {
  const alertBox = document.getElementById('job-failure');
  if (!alertBox) return;
  let seen = null;
  try { seen = localStorage.getItem('clp-addons-seen-job'); } catch (e) {}
  if (seen === alertBox.getAttribute('data-job')) alertBox.remove();
})();

// Notes are read by opening them, and a new addon without any by opening it
// from here. Recorded on the server, so every administrator and device stops
// seeing them. Kept alive past the navigation the click starts; a lost one
// only leaves the badge up.
function markNewsRead(items) {
  const unread = items.filter((item) => item && item.hasAttribute('data-news'));
  if (!unread.length) return;
  fetch(CLP_BASE + '/api/addons/news-seen', {
    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-CLP-Addons-CSRF': csrf() },
    body: JSON.stringify({ addons: unread.map((item) => item.dataset.managerJobCard) }),
  }).then((response) => {
    if (!response.ok) return;
    unread.forEach((item) => {
      item.removeAttribute('data-news');
      const closed = item.querySelector('[data-notes][aria-expanded="false"]');
      if (closed && CLP_ROOT.activeElement === closed) item.querySelector('.addon-name a').focus({ preventScroll: true });
      item.querySelectorAll('.addon-news, [data-notes][aria-expanded="false"]').forEach((badge) => badge.remove());
    });
    CLP_ROOT.querySelectorAll('[data-read-all]').forEach((all) => {
      const group = all.closest('.addon-group');
      if (group.querySelector('[data-news]')) return;
      if (CLP_ROOT.activeElement === all) {
        const title = group.querySelector('h2');
        title.tabIndex = -1;
        title.focus({ preventScroll: true });
      }
      all.remove();
    });
    showBadge();
  }).catch(() => {});
}

function readNews(event) {
  const link = event.target instanceof Element ? event.target.closest('[data-news] a[href]') : null;
  const item = link && link.closest('[data-news]');
  if (item && !item.querySelector('[data-notes]')) markNewsRead([item]);
}

// The badge after the list changed: notes light it only while an enabled
// addon has unread ones. Our other pages
// have no addons listed, which says nothing about the notes.
function showBadge() {
  if (!CLP_ROOT.querySelector('.addon-item')) return;
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('clp-addons-badge') || 'null'); } catch (e) {}
  if (saved && !CLP_ROOT.querySelector('.is-on[data-news]')) clpGuide.badge(Object.assign({}, saved, { news: false }));
  else clpGuide.badge();
}
document.addEventListener('click', readNews);
// The addon the update pop-up, or the Updates page, sent the administrator to.
if (/^#addon-/.test(location.hash)) flashTarget();
// A middle click opens it in a tab without a click event; a right click opens nothing.
document.addEventListener('auxclick', (event) => { if (event.button === 1) readNews(event); });
