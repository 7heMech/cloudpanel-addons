function disableMode() {
  const list = CLP_ROOT.getElementById('addons-on');
  const on = list.classList.toggle('is-disabling');
  list.querySelector('[data-disable-mode]').textContent = on ? 'Done' : 'Disable an addon';
}

// A switch moves when the job has finished, not when it is asked for.
document.addEventListener('click', (event) => {
  if (event.target instanceof Element && event.target.matches('[data-addon-switch]')) event.preventDefault();
});

document.addEventListener('keydown', (event) => {
  if (!(event.target instanceof Element)) return;
  const list = CLP_ROOT.getElementById('addons-on');
  if (event.key === 'Escape' && list && list.classList.contains('is-disabling') && !document.querySelector('dialog[open]')) {
    disableMode();
    list.querySelector('[data-disable-mode]').focus();
  }
  if (event.key === 'Enter' && event.target.id === 'addon-find' && event.target.value.trim()) {
    const link = CLP_ROOT.querySelector('.addon-row:not([hidden]) .addon-name a');
    if (link) link.click();
  }
});

// What changed names each addon until its page was opened.
const digestShowNewsRead = showNewsRead;
showNewsRead = function (rows) {
  rows.filter(Boolean).forEach((row) => {
    CLP_ROOT.querySelectorAll('[data-digest="' + row.dataset.managerJobCard + '"]').forEach((node) => node.remove());
  });
  const digest = CLP_ROOT.getElementById('addon-digest');
  if (digest && !digest.querySelector('[data-digest]')) digest.remove();
  digestShowNewsRead(rows);
};

// Turning an addon on or off moves it to its place in the one list, so show where it went.
const listJobFinished = managerJobFinished;
managerJobFinished = async function (job) {
  await listJobFinished(job);
  const row = job && job.state === 'done' && CLP_ROOT.querySelector('.addons-v3') && CLP_ROOT.getElementById('addon-' + job.addon);
  if (!row) return;
  row.scrollIntoView({ block: 'nearest' });
  row.classList.add('is-flashed');
  setTimeout(() => row.classList.remove('is-flashed'), 2400);
};
