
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
  if (heading && heading.parentNode) heading.parentNode.insertBefore(card, heading.nextSibling);
  else {
    const parent = CLP_ROOT.querySelector('main') || CLP_ROOT.body || CLP_ROOT;
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(card);
  }
  return card;
}

function describeManagerJob(job) {
  if (!job) return 'Working';
  if (job.kind === 'update') return 'Updating clp-addons';
  return (job.kind === 'disable' ? 'Disabling ' : 'Enabling ') + (job.addon || 'an addon');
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
  findAddons();
  showBadge();
  // What needs action or is left to do can depend on the addon too, which only the server knows.
  clpGuide.refresh();
  if (shown && job && job.state === 'done' && job.warnings && job.warnings.length) {
    // The Addons page's own notice says them all; the message only sends the eye there.
    notify((job.kind === 'disable' ? 'Disabled ' : 'Enabled ') + (job.addon || 'the addon') + '. See what to check ' + (setup ? 'on the Addons page.' : 'at the top of the page.'), 'warn');
  } else if (shown && job && job.state === 'done') {
    notify((job.kind === 'disable' ? 'Disabled ' : 'Enabled ') + (job.addon || 'the addon') + '.', 'ok');
  } else if (shown && job) {
    notify('Job failed: ' + (job.error || job.step), 'error');
  }
}

function findAddons() {
  const find = CLP_ROOT.getElementById('addon-find');
  if (!find) return;
  const words = find.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  CLP_ROOT.querySelectorAll('.addon-list').forEach(function (list) {
    let matches = 0;
    list.querySelectorAll('.addon-row').forEach(function (row) {
      const text = (row.dataset.find || '').toLowerCase();
      row.hidden = !words.every(function (word) { return text.indexOf(word) !== -1; });
      if (!row.hidden) matches++;
    });
    list.hidden = matches === 0;
    shown += matches;
  });
  const none = CLP_ROOT.getElementById('addon-none');
  if (none) none.hidden = shown > 0;
}

async function enableAddon(name, source) {
  // Set by the server only where enabling changes something at once.
  const asks = source && source.dataset && source.dataset.enable ? JSON.parse(source.dataset.enable) : null;
  if (asks && !await confirmAction({
    title: 'Enable ' + asks.title + '?',
    text: 'This happens as soon as you enable it:',
    details: asks.lines,
    confirmLabel: asks.installs ? 'Install ' + asks.installs + ' and enable' : 'Enable',
  })) return;
  clearNotice();
  startManagerJob('/api/addons/' + encodeURIComponent(name) + '/enable', 'Enabling ' + name, source, name);
}

// The same dialog every addon uses for an operator's decision, not the
// browser's confirm(), which cannot be styled or carry a details list and reads
// as the page having gone wrong.
async function disableAddon(name, title, source) {
  const accepted = await confirmAction({
    // The name the card shows, not the slug the route takes: an operator
    // reading "Disable instatic?" under a card headed "Instatic CMS" has to
    // stop and match them up.
    title: 'Disable ' + (title || name) + '?',
    text: 'It stops appearing in CloudPanel and its pages stop answering.',
    details: JSON.parse(source.dataset.disable),
    confirmLabel: 'Disable',
    danger: true,
  });
  if (!accepted) return;
  clearNotice();
  startManagerJob('/api/addons/' + encodeURIComponent(name) + '/disable', 'Disabling ' + name, source, name);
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
}

(function () {
  const alertBox = document.getElementById('job-failure');
  if (!alertBox) return;
  let seen = null;
  try { seen = localStorage.getItem('clp-addons-seen-job'); } catch (e) {}
  if (seen === alertBox.getAttribute('data-job')) alertBox.remove();
})();

// New and Changed are for an addon nobody has opened since this release
// marked it. Opening it from its row is the read, recorded on the server so
// every administrator and device stops seeing it. Kept alive past the
// navigation the click starts; a lost one only leaves the badge up.
function readNews(event) {
  const link = event.target instanceof Element ? event.target.closest('[data-news] a[href]') : null;
  if (!link) return;
  const name = link.closest('[data-manager-job-card]').getAttribute('data-manager-job-card');
  fetch(CLP_BASE + '/api/addons/' + encodeURIComponent(name) + '/news-seen', {
    method: 'POST', keepalive: true, headers: { 'X-CLP-Addons-CSRF': csrf() },
  }).then((response) => { if (response.ok) showNewsRead([link.closest('[data-news]')]); }).catch(() => {});
}

function showNewsRead(rows) {
  rows.filter(Boolean).forEach((row) => {
    row.removeAttribute('data-news');
    row.querySelectorAll('.addon-news, .addon-changed').forEach((node) => node.remove());
  });
  const all = CLP_ROOT.querySelector('[data-news-all]');
  if (all && !CLP_ROOT.querySelector('[data-news]')) all.remove();
  showBadge();
}

// The badge after the list changed: notes light it only while an enabled
// addon, the only kind with a link in its row, has unread ones. Our other pages
// have no rows, which says nothing about the notes.
function showBadge() {
  if (!CLP_ROOT.querySelector('.addon-row')) return;
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('clp-addons-badge') || 'null'); } catch (e) {}
  if (saved && !CLP_ROOT.querySelector('[data-news] a[href]')) clpGuide.badge(Object.assign({}, saved, { news: false }));
  else clpGuide.badge();
}
document.addEventListener('click', readNews);
// The row the update pop-up, or the Updates page, sent the administrator to.
if (/^#addon-/.test(location.hash)) flashTarget();
// A middle click opens it in a tab without a click event; a right click opens nothing.
document.addEventListener('auxclick', (event) => { if (event.button === 1) readNews(event); });

function readAllNews(button) {
  button.disabled = true;
  fetch(CLP_BASE + '/api/addons/news-seen', {
    method: 'POST', headers: { 'X-CLP-Addons-CSRF': csrf() },
  }).then((response) => {
    if (!response.ok) throw new Error('not marked');
    showNewsRead(Array.from(CLP_ROOT.querySelectorAll('[data-news]')));
  }).catch(() => { button.disabled = false; });
}
