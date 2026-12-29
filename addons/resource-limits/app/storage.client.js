// `over`: the sites a change would put over their storage at once, as root named them.
function confirmStorage(over) {
  return confirmAction({
    title: over.length === 1 ? over[0].domain + ' would be full at once' : plural(over.length, 'site') + ' would be full at once',
    text: 'A full site can save no new files, and from 110% its databases take no new rows.',
    details: over.map(function (site) { return site.domain + ': ' + site.text; }),
    confirmLabel: 'Limit anyway',
    danger: true,
  });
}

function setStorage(control) {
  return send('/api/storage', { on: control.checked }, control.checked ? 'Counting files.' : 'Storage limits are off.', control,
    control.checked ? 'Starting the count…' : 'Taking the limits back…', true).then(followStorage);
}

async function reviewStorage(button) {
  const over = JSON.parse(button.dataset.over);
  if (!await confirmStorage(over)) return;
  await send('/api/storage', { on: true, over: over.map(function (site) { return site.domain; }) }, 'Storage limits are on.', button, 'Switching storage limits on…', true);
}

function followStorage() {
  followJobProgress(async function (job) {
    if (job.state === 'failed') notify('The files were not counted: ' + (job.error || job.step), 'error');
    try { paintResources((await call('/api/view')).html); }
    catch (error) { notify('The count has ended, but the page could not be refreshed. Reload it.', 'error'); return; }
    const review = CLP_ROOT.getElementById('storage-review');
    if (review) reviewStorage(review);
    else if (job.state !== 'failed') announce('Storage limits are on.');
  });
}
