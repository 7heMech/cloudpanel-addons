// Picked while another job ran, which repaints the page when it ends.
let stillPicked = null;

const verbOf = (kind) => kind === 'enable' ? 'Enable' : 'Disable';
const stateWord = (kind, state) => ({ queued: 'Waiting', running: verbOf(kind).slice(0, -1) + 'ing', done: verbOf(kind) + 'd', failed: 'Failed' })[state];

const addonGroup = (kind) => CLP_ROOT.querySelector('[data-group="' + kind + '"]');
const pickedIn = (group) => group ? Array.from(group.querySelectorAll('.addon-pick:checked')) : [];

function paintPicked(group) {
  if (!group) return;
  const count = pickedIn(group).length;
  const disabling = group.dataset.group === 'disable';
  const mode = group.classList.contains('is-disabling');
  const apply = group.querySelector('[data-apply]');
  const picked = group.querySelector('[data-picked]');
  group.classList.toggle('has-picked', count > 0);
  apply.hidden = count === 0;
  group.querySelector('[data-clear]').hidden = disabling ? !mode : count === 0;
  const free = (!disabling || mode) && group.querySelector('.addon-pick:not(:disabled)');
  picked.textContent = count ? count + ' selected' : free ? picked.dataset.hint : '';
}

function clearPicked(group) {
  const first = pickedIn(group)[0];
  pickedIn(group).forEach((box) => { box.checked = false; });
  paintPicked(group);
  findAddons();
  if (first && !first.hidden) first.focus({ preventScroll: true });
}

function disableMode(on) {
  const group = addonGroup('disable');
  group.classList.toggle('is-disabling', on);
  group.querySelectorAll('.addon-pick, .addon-lock').forEach((control) => { control.hidden = !on; });
  // Under its checkbox nothing else in the row is there to press. The name stays to be read, without its link.
  group.querySelectorAll('[data-notes], .addon-notes').forEach((part) => { part.inert = on; });
  group.querySelectorAll('.addon-name a').forEach((name) => {
    if (on) {
      name.dataset.href = name.getAttribute('href');
      name.removeAttribute('href');
    } else if (name.dataset.href) name.setAttribute('href', name.dataset.href);
  });
  group.querySelector('[data-disable-mode]').hidden = on;
  pickedIn(group).forEach((box) => { box.checked = false; });
  paintPicked(group);
  if (!on) findAddons();
  // Not in a row the search hides.
  const row = '.addon-item:not([hidden]) ';
  group.querySelector(on ? row + '.addon-pick, ' + row + '.addon-lock' : '[data-disable-mode]').focus({ preventScroll: true });
}

/** One question for all of them, about only those that change something at once. */
function askAbout(kind, boxes) {
  const picked = boxes.map((box) => Object.assign({ title: box.dataset.title, lines: [], installs: '' }, JSON.parse(box.dataset.asks)));
  const titles = picked.map((addon) => addon.title);
  const name = listNames(titles.length > 3 ? titles.slice(0, 2).concat((titles.length - 2) + ' more') : titles);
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
    const { jobId, job, existing } = res.data;
    if (!existing) boxes.forEach((box) => { box.checked = false; });
    else {
      stillPicked = { kind, names: boxes.map((box) => box.value) };
      notify('Another change is still running. Yours has not started: press ' + verbOf(kind) + ' again once it has ended.', 'warn');
    }
    paintPicked(group);
    const own = addonGroup(job.kind);
    const card = own ? own.querySelector('.addon-head') : managerJobCard(null, 'update', true);
    if (own) {
      const progress = own.querySelector('.addon-progress');
      progress.setAttribute('data-manager-job-status', '');
      progress.hidden = false;
      progress.querySelector('pre').id = 'job-log';
    } else showJob(describeManagerJob(job), card);
    paintAddonJob(job);
    watchJob(jobId, card, managerJobFinished, paintAddonJob);
  } catch (error) {
    busy(false);
    notify(error.message, 'error');
  }
}

function paintAddonJob(job) {
  if (!job || job.kind === 'update') return;
  const addons = job.addons || [];
  addons.forEach((addon) => {
    const row = CLP_ROOT.getElementById('addon-' + addon.name);
    if (!row) return;
    let state = row.querySelector('.addon-state');
    if (!state) {
      state = document.createElement('span');
      row.querySelector('.addon-slot').prepend(state);
    }
    state.className = 'badge addon-state state-' + addon.state;
    state.textContent = stateWord(job.kind, addon.state);
  });
  const group = addonGroup(job.kind);
  const ended = addons.filter((addon) => addon.state === 'done' || addon.state === 'failed').length;
  const text = stateWord(job.kind, 'running') + (addons.length > 1 ? ' ' + Math.min(addons.length, ended + 1) + ' of ' + addons.length : '');
  const status = group && group.querySelector('[data-progress]');
  if (status && status.textContent !== text) status.textContent = text;
}

function addonsRepainted(job) {
  startAddonGroups();
  if (stillPicked) {
    const { kind, names } = stillPicked;
    stillPicked = null;
    const group = addonGroup(kind);
    if (group && kind === 'disable') disableMode(true);
    // Not those another tab's job failed for, which the page brings picked.
    CLP_ROOT.querySelectorAll('.addon-pick').forEach((box) => { box.checked = names.includes(box.value); });
    CLP_ROOT.querySelectorAll('.addon-group').forEach(paintPicked);
  }
  findAddons();
  if (!job || !job.addons) return;
  job.addons.filter((addon) => addon.state === 'done').forEach((addon) => ringAddon(addon.name));
  // What had the focus went with the old page; anything that kept it keeps it.
  if (CLP_ROOT.activeElement && CLP_ROOT.activeElement !== document.body) return;
  const group = addonGroup(job.kind === 'enable' ? 'disable' : 'enable') || addonGroup(job.kind);
  const target = CLP_ROOT.getElementById('job-failure') || group.querySelector('h2');
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

/** The job ended but the page could not be drawn anew, so it goes on as it is, without what the job already switched. */
function addonsNotRepainted(job) {
  if (!job || !job.addons) return;
  paintAddonJob(job);
  CLP_ROOT.querySelectorAll('.addon-progress').forEach((progress) => {
    progress.removeAttribute('data-manager-job-status');
    progress.hidden = true;
  });
  if (CLP_ROOT.querySelector('.is-disabling')) disableMode(false);
  job.addons.forEach((addon) => {
    const row = CLP_ROOT.getElementById('addon-' + addon.name);
    if (!row) return;
    if (addon.state === 'queued' || addon.state === 'running') row.querySelector('.addon-state').remove();
    if (addon.state !== 'done') return;
    const box = row.querySelector('.addon-pick');
    if (box) box.disabled = true;
    row.querySelectorAll('.addon-name a').forEach((link) => link.removeAttribute('href'));
  });
  CLP_ROOT.querySelectorAll('.addon-group').forEach(paintPicked);
}

function ringAddon(name) {
  const row = CLP_ROOT.getElementById('addon-' + name);
  if (!row) return;
  row.classList.add('is-flashed');
  setTimeout(() => row.classList.remove('is-flashed'), 2400);
}

/** A link to an addon that is off brings it here picked, one click from enabled, and one to its notes opens them. */
function pickLinked() {
  const noted = /^#addon-notes-(.+)$/.exec(location.hash);
  if (noted) {
    const item = CLP_ROOT.getElementById('addon-' + noted[1]);
    const badge = item && item.querySelector('[data-notes]');
    if (badge && badge.getAttribute('aria-expanded') !== 'true') badge.click();
    if (item) item.scrollIntoView();
    ringAddon(noted[1]);
    return;
  }
  const row = /^#addon-/.test(location.hash) && CLP_ROOT.getElementById(location.hash.slice(1));
  const box = row && row.classList.contains('is-off') && row.querySelector('.addon-pick');
  if (!box || box.disabled) return;
  box.checked = true;
  paintPicked(box.form);
}

// The group's heading follows the page only while the group is on screen; past
// it, its buttons go to the bottom of the screen, above the bar back to Setup.
const awayWatcher = new IntersectionObserver((entries) => {
  entries.forEach((entry) => entry.target.classList.toggle('is-away', !entry.isIntersecting));
}, { rootMargin: '0px 0px -60px 0px' });

// The page keeps room for that bar while it is there; the bar itself is in a tree of its own.
const keepAboveBar = () => CLP_ROOT.getElementById('clp-content').style.setProperty('--addons-bottom', document.body.style.paddingBottom || '0px');
new MutationObserver(keepAboveBar).observe(document.body, { attributes: true, attributeFilter: ['style'] });
keepAboveBar();

function startAddonGroups() {
  awayWatcher.disconnect();
  CLP_ROOT.querySelectorAll('.addon-group').forEach((group) => {
    awayWatcher.observe(group);
    paintPicked(group);
  });
}

/** Opened, a row's notes are read, and closed again they are gone from here. */
function toggleNotes(button) {
  const notes = CLP_ROOT.getElementById(button.getAttribute('aria-controls'));
  notes.hidden = !notes.hidden;
  button.setAttribute('aria-expanded', String(!notes.hidden));
  const item = button.closest('.addon-item');
  if (!notes.hidden) markNewsRead([item]);
  else if (!item.hasAttribute('data-news')) {
    button.remove();
    item.querySelector('.addon-name a').focus({ preventScroll: true });
  }
}

const readAll = () => markNewsRead(Array.from(CLP_ROOT.querySelectorAll('.is-on[data-news]')));

function findAddons() {
  const find = CLP_ROOT.getElementById('addon-find');
  if (!find) return;
  const words = find.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  CLP_ROOT.querySelectorAll('.addon-group').forEach((group) => {
    let matches = 0;
    group.querySelectorAll('.addon-item').forEach((item) => {
      const text = (item.dataset.find || '').toLowerCase();
      item.hidden = !words.every((word) => text.includes(word));
      if (!item.hidden) matches++;
    });
    // What is picked can be enabled whatever the search shows.
    group.hidden = matches === 0 && !pickedIn(group).length;
    shown += matches;
  });
  const none = CLP_ROOT.getElementById('addon-none');
  if (none) none.hidden = shown > 0;
}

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
  // Else it would start the job for the others picked.
  if (event.key === 'Enter' && event.target.matches('.addon-pick:not(:checked)')) {
    event.preventDefault();
    event.target.click();
  }
  if (event.key === 'Enter' && event.target.id === 'addon-find' && event.target.value.trim()) {
    const link = CLP_ROOT.querySelector('.addon-item:not([hidden]) .addon-name a');
    if (link) link.click();
  }
});

if (!CLP_ROOT.getElementById('job-failure')) forgetFailed();
startAddonGroups();
pickLinked();
window.addEventListener('hashchange', pickLinked);
