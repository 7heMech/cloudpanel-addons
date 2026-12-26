const JOB_WORDS = {
  enable: { queued: 'Waiting', running: 'Enabling', done: 'Enabled', failed: 'Failed' },
  disable: { queued: 'Waiting', running: 'Disabling', done: 'Disabled', failed: 'Failed' },
};

const addonGroup = (kind) => CLP_ROOT.querySelector('[data-group="' + kind + '"]');
const pickedIn = (group) => group ? Array.from(group.querySelectorAll('.addon-pick:checked')) : [];
const countAddons = (count) => count + (count === 1 ? ' addon' : ' addons');
const listNames = (names) => new Intl.ListFormat('en').format(names);

function paintPicked(group) {
  if (!group) return;
  const count = pickedIn(group).length;
  const disabling = group.dataset.group === 'disable';
  const mode = group.classList.contains('is-disabling');
  const apply = group.querySelector('[data-apply]');
  group.classList.toggle('has-picked', count > 0);
  apply.hidden = count === 0;
  group.querySelector('[data-clear]').hidden = disabling ? !mode : count === 0;
  group.querySelector('[data-picked]').textContent = count ? count + ' selected' : '';
}

function clearPicked(group) {
  const first = pickedIn(group)[0];
  pickedIn(group).forEach((box) => { box.checked = false; });
  paintPicked(group);
  if (first && !first.hidden) first.focus({ preventScroll: true });
}

function disableMode(on) {
  const group = addonGroup('disable');
  group.classList.toggle('is-disabling', on);
  group.querySelectorAll('.addon-pick, .addon-lock').forEach((control) => { control.hidden = !on; });
  // Under its checkbox the name is not a second thing to press.
  group.querySelectorAll('.addon-name a').forEach((link) => { link.inert = on; });
  group.querySelector('[data-disable-mode]').hidden = on;
  pickedIn(group).forEach((box) => { box.checked = false; });
  paintPicked(group);
  group.querySelector(on ? '.addon-pick' : '[data-disable-mode]').focus({ preventScroll: true });
}

/** One question for all of them, about only those that change something at once. */
function askAbout(kind, boxes) {
  const picked = boxes.map((box) => Object.assign({ title: box.dataset.title, lines: [], installs: '' }, JSON.parse(box.dataset.asks)));
  const name = picked.length > 3 ? countAddons(picked.length) : listNames(picked.map((addon) => addon.title));
  const line = (addon) => (text) => picked.length > 1 ? addon.title + ': ' + text : text;
  if (kind === 'disable') {
    const several = picked.length > 1;
    return confirmAction({
      title: 'Disable ' + name + '?',
      text: several ? 'They stop appearing in CloudPanel and their pages stop answering.' : 'It stops appearing in CloudPanel and its pages stop answering.',
      // The last line is about settings, and true of each.
      details: several ? picked.flatMap((addon) => addon.lines.slice(0, -1).map(line(addon))).concat('Their settings are kept.') : picked[0].lines,
      confirmLabel: 'Disable', danger: true,
    });
  }
  const asks = picked.filter((addon) => addon.lines.length);
  if (!asks.length) return Promise.resolve(true);
  const installs = asks.map((addon) => addon.installs).filter(Boolean);
  return confirmAction({
    title: 'Enable ' + name + '?',
    text: 'This happens as soon as you enable ' + (picked.length > 1 ? 'them:' : 'it:'),
    details: asks.flatMap((addon) => addon.lines.map(line(addon))),
    confirmLabel: installs.length ? 'Install ' + listNames(installs) + ' and enable' : 'Enable',
  });
}

async function changePicked(event, group) {
  event.preventDefault();
  const kind = group.dataset.group;
  const boxes = pickedIn(group);
  if (!boxes.length || boxes[0].disabled || !await askAbout(kind, boxes)) return;
  clearNotice();
  busy(true);
  try {
    const res = await call('/api/addons/' + kind, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ addons: boxes.map((box) => box.value) }),
    });
    const progress = group.querySelector('.addon-progress');
    progress.setAttribute('data-manager-job-status', '');
    progress.hidden = false;
    progress.querySelector('pre').id = 'job-log';
    boxes.forEach((box) => { box.checked = false; });
    paintPicked(group);
    paintAddonJob(res.data.job);
    watchJob(res.data.jobId, progress, managerJobFinished);
  } catch (error) {
    busy(false);
    notify(error.message, 'error');
  }
}

function paintAddonJob(job) {
  if (!job || !JOB_WORDS[job.kind]) return;
  const addons = job.addons || [{ name: job.addon, state: job.state }];
  addons.forEach((addon) => {
    const row = CLP_ROOT.getElementById('addon-' + addon.name);
    if (!row) return;
    let state = row.querySelector('.addon-state');
    if (!state) {
      state = document.createElement('span');
      row.querySelector('.addon-slot').prepend(state);
    }
    state.className = 'badge addon-state state-' + addon.state;
    state.textContent = JOB_WORDS[job.kind][addon.state];
  });
  const group = addonGroup(job.kind);
  const ended = addons.filter((addon) => addon.state === 'done' || addon.state === 'failed').length;
  const text = JOB_WORDS[job.kind].running + (addons.length > 1 ? ' ' + Math.min(addons.length, ended + 1) + ' of ' + addons.length : '');
  const status = group && group.querySelector('[data-progress]');
  if (status && status.textContent !== text) status.textContent = text;
}

const paintJobAlone = updateJobUI;
updateJobUI = function (job, log, root) {
  // Its log opens over the list, so only when asked.
  const output = CLP_ROOT.querySelector('[data-output]:has(#job-log)');
  if (output) output.dataset.userClosed = 'true';
  paintAddonJob(job);
  return paintJobAlone(job, log, root);
};

const finishOtherJob = managerJobFinished;
managerJobFinished = async function (job) {
  if (!job || !JOB_WORDS[job.kind]) return finishOtherJob(job);
  const shown = await repaintPage();
  const addons = job.addons || [{ name: job.addon, title: job.addon, state: job.state, error: job.error }];
  startAddonGroups();
  findAddons();
  showBadge();
  clpGuide.refresh();
  if (!shown) return;
  const done = addons.filter((addon) => addon.state === 'done');
  done.forEach((addon) => ringAddon(addon.name));
  const failed = addons.filter((addon) => addon.state === 'failed');
  if (!failed.length) notify(JOB_WORDS[job.kind].done + ' ' + listNames(done.map((addon) => addon.title)) + '.', 'ok');
  // The page's own notice says why; the message only sends the eye there.
  const notice = CLP_ROOT.getElementById('job-failure');
  if (failed.length && !(notice && notice.getBoundingClientRect().bottom > 0)) {
    notify(listNames(failed.map((addon) => addon.title)) + (failed.length > 1 ? ' were' : ' was') + ' not ' + job.kind + 'd. See why at the top of the page.', 'error');
  }
};

function ringAddon(name) {
  const row = CLP_ROOT.getElementById('addon-' + name);
  if (!row) return;
  row.classList.add('is-flashed');
  setTimeout(() => row.classList.remove('is-flashed'), 2400);
}

/** A link to an addon that is off brings it here picked, one click from enabled. */
function pickLinked() {
  const row = /^#addon-/.test(location.hash) && CLP_ROOT.getElementById(location.hash.slice(1));
  const box = row && row.classList.contains('is-off') && row.querySelector('.addon-pick');
  if (!box || box.disabled) return;
  box.checked = true;
  paintPicked(box.form);
}

// The group's heading follows the page only while the group is on screen; past
// it, its buttons go to the bottom of the screen, above the bar back to Setup.
const awayWatcher = new IntersectionObserver((entries) => {
  entries.forEach((entry) => {
    const bar = CLP_ROOT.querySelector('.guide-bar');
    entry.target.style.setProperty('--addons-bottom', (bar ? bar.offsetHeight : 0) + 'px');
    entry.target.classList.toggle('is-away', !entry.isIntersecting);
  });
}, { rootMargin: '0px 0px -60px 0px' });

function startAddonGroups() {
  awayWatcher.disconnect();
  CLP_ROOT.querySelectorAll('.addon-group').forEach((group) => {
    awayWatcher.observe(group);
    paintPicked(group);
  });
}

const findAnyAddon = findAddons;
findAddons = function () {
  findAnyAddon();
  // What is picked can be enabled whatever the search shows.
  CLP_ROOT.querySelectorAll('.addon-group').forEach((group) => { if (pickedIn(group).length) group.hidden = false; });
};

const dismissAnyFailure = dismissFailure;
dismissFailure = function (id) {
  dismissAnyFailure(id);
  forgetFailed();
};

function forgetFailed() {
  CLP_ROOT.querySelectorAll('.addon-state.state-failed').forEach((state) => {
    state.closest('.addon-item').querySelectorAll('.addon-pick').forEach((box) => { box.checked = false; });
    state.remove();
  });
  CLP_ROOT.querySelectorAll('.addon-group').forEach(paintPicked);
}

document.addEventListener('change', (event) => {
  if (event.target instanceof Element && event.target.matches('.addon-pick')) paintPicked(event.target.form);
});

document.addEventListener('keydown', (event) => {
  if (!(event.target instanceof Element) || document.querySelector('dialog[open]')) return;
  const group = event.target.closest('.addon-group');
  if (event.key === 'Escape' && group) {
    if (group.classList.contains('is-disabling')) disableMode(false);
    else if (pickedIn(group).length) clearPicked(group);
  }
  if (event.key === 'Enter' && event.target.id === 'addon-find' && event.target.value.trim()) {
    const link = CLP_ROOT.querySelector('.addon-row:not([hidden]) .addon-name a');
    if (link) link.click();
  }
});

// What changed has each addon until its page was opened.
const showAnyNewsRead = showNewsRead;
showNewsRead = function (rows) {
  rows.filter(Boolean).forEach((row) => {
    const name = row.dataset.managerJobCard;
    const notes = CLP_ROOT.getElementById('release-changes-' + name);
    if (notes) notes.closest('li').remove();
    CLP_ROOT.querySelectorAll('[data-changed="' + name + '"]').forEach((node) => node.remove());
  });
  const changes = CLP_ROOT.getElementById('addon-changes');
  if (changes && !changes.querySelector('[data-changed]')) changes.remove();
  showAnyNewsRead(rows);
};

if (!CLP_ROOT.getElementById('job-failure')) forgetFailed();
startAddonGroups();
pickLinked();
window.addEventListener('hashchange', pickLinked);
