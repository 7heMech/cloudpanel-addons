function paintProfileModes() {
  const root = CLP_ROOT.getElementById('category-profile');
  if (!root) return;
  const mode = root.querySelector('[data-field="pm"]').value;
  root.querySelectorAll('[data-modes]').forEach(function (field) {
    field.hidden = field.dataset.modes.split(' ').indexOf(mode) === -1;
  });
}

// The server checks all of this again; refusing here is only so an obvious
// slip does not cost a round trip.
function readProfile() {
  const root = CLP_ROOT.getElementById('category-profile');
  if (!root) return null;
  const profile = {};
  let bad = null;
  root.querySelectorAll('[data-field]').forEach(function (input) {
    const key = input.dataset.field;
    if (key === 'pm') { profile.pm = input.value; return; }
    const raw = input.value.trim();
    if (!/^[0-9]+$/.test(raw)) {
      if (!bad) bad = input;
      return;
    }
    profile[key] = Number(raw);
  });
  if (bad) {
    const more = CLP_ROOT.getElementById('category-more');
    if (more && more.contains(bad)) more.open = true;
    if (bad.focus) bad.focus();
    notify(((CLP_ROOT.querySelector('label[for="' + bad.id + '"]') || {}).textContent || bad.dataset.field) + ' must be a whole number.', 'error');
    return null;
  }
  return profile;
}

function writeProfile(profile) {
  const root = CLP_ROOT.getElementById('category-profile');
  if (!root) return;
  root.querySelectorAll('[data-field]').forEach(function (input) {
    input.value = profile[input.dataset.field];
  });
  paintProfileModes();
}

function paintResources(html) {
  repaintView(CLP_ROOT.getElementById('clp-content'), html);
  hold(false);
}

function withFailures(message, failures) {
  if (!failures || !failures.length) return { message: message, kind: 'ok' };
  return {
    message: message + ' ' + plural(failures.length, 'site') + ' could not be written: ' + failures.join('; '),
    kind: 'warn',
  };
}

// `shown`: the page shows the result by itself, so it is only read out. A change
// that would fill sites at once is refused with their names, and sent again with
// those once somebody has seen them.
async function send(path, body, done, control, progress, shown) {
  clearNotice();
  hold(true);
  const finish = control ? working(control, progress) : function () {};
  try {
    const reply = await call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const flash = withFailures(done, (reply.data || {}).failures);
    finish();
    paintResources(reply.html);
    if (!shown || flash.kind !== 'ok') notify(flash.message, flash.kind);
    else announce(flash.message);
    return true;
  } catch (error) {
    finish();
    const over = error.data && error.data.over;
    if (over) {
      hold(false);
      if (await confirmStorage(over)) {
        return send(path, Object.assign({}, body, { over: over.map(function (site) { return site.domain; }) }), done, control, progress, shown);
      }
    }
    if (control && control.type === 'checkbox') control.checked = !control.checked;
    if (control && control.dataset.current !== undefined) control.value = control.dataset.current;
    if (!over) notify(error.message, 'error');
    // A refusal may carry the page as it is now.
    if (error.data && error.data.html) paintResources(error.data.html);
    hold(false);
    return false;
  }
}

// --- categories -----------------------------------------------------------

function openCategoryDialog(button) {
  const dialog = CLP_ROOT.getElementById('category-dialog');
  if (!dialog) return;
  const row = button.closest('[data-category]');
  const category = row ? JSON.parse(row.dataset.category) : null;
  dialog.dataset.categoryId = category ? category.id : '';
  CLP_ROOT.getElementById('category-dialog-title').textContent = category ? 'Edit category' : 'New category';
  CLP_ROOT.getElementById('category-name').value = category ? category.name : '';
  CLP_ROOT.getElementById('category-description').value = category ? category.description : '';
  writeProfile(category ? Object.assign({ storage: category.storage }, category.profile) : JSON.parse(dialog.dataset.defaultProfile));
  CLP_ROOT.getElementById('category-more').open = false;
  CLP_ROOT.getElementById('category-delete').hidden = !category;
  dialog.showModal();
}

async function saveCategory() {
  const dialog = CLP_ROOT.getElementById('category-dialog');
  const name = CLP_ROOT.getElementById('category-name').value.trim();
  if (!name) {
    notify('Give the category a name first.', 'warn');
    return;
  }
  const profile = readProfile();
  if (!profile) return;
  const storage = profile.storage;
  delete profile.storage;
  const id = dialog.dataset.categoryId || null;
  await send('/api/categories', {
    id: id,
    name: name,
    description: CLP_ROOT.getElementById('category-description').value.trim(),
    profile: profile,
    storage: storage,
  }, id
    ? 'Saved. Every site in this category now runs these limits.'
    : 'Category created. Assign sites to it in Sites.');
}

async function deleteCategory() {
  const id = CLP_ROOT.getElementById('category-dialog').dataset.categoryId;
  const row = Array.from(CLP_ROOT.querySelectorAll('[data-category]')).find(function (item) { return JSON.parse(item.dataset.category).id === id; });
  const category = JSON.parse(row.dataset.category);
  const count = Number(row.dataset.sites || '0');
  const isDefault = CLP_ROOT.getElementById('default-category').value === category.id;
  const accepted = await confirmAction({
    title: 'Delete ' + category.name + '?',
    text: count
      ? plural(count, 'site') + (count === 1 ? ' in it goes' : ' in it go') + ' back to CloudPanel’s limits: on demand, up to 250 workers, recycled every 100 requests.'
      : 'No site is in it.',
    details: isDefault ? ['New sites get CloudPanel’s limits until you choose another category for them.'] : [],
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!accepted) return;
  await send('/api/categories/delete', { id: category.id }, 'Category deleted.', null, '', !count);
}

async function setDefaultCategory(select) {
  const id = select.value || null;
  const label = select.options[select.selectedIndex].textContent;
  const saved = await send('/api/default', { categoryId: id }, id
    ? 'New sites will join ' + label + '. Sites that already exist are unchanged.'
    : 'New sites will keep the CloudPanel limits. Sites that already exist are unchanged.');
  if (!saved) {
    const previous = Array.from(select.options).find(function (option) { return option.defaultSelected; });
    select.value = previous ? previous.value : '';
  }
}

// --- sites ----------------------------------------------------------------

function categoryLabel(id) {
  const picker = CLP_ROOT.getElementById('bulk-category');
  const option = picker ? picker.querySelector('option[value="' + id + '"]') : null;
  return option ? option.textContent : id;
}

// One row is the ordinary correction after a fleet-wide change, so it acts at
// once rather than behind a confirmation: it chooses limits rather than
// destroying anything, and choosing again puts it back.
async function assignRow(select) {
  const row = select.closest('tr[data-domain]');
  const id = select.value || null;
  const saved = await send('/api/assign', { domains: [row.dataset.domain], categoryId: id }, id
    ? row.dataset.domain + ' is now in ' + categoryLabel(id) + '.'
    : row.dataset.domain + ' is back on the CloudPanel limits.');
  if (!saved) select.value = row.dataset.categoryId || '';
}

async function assignSelected() {
  const rows = selectedRows();
  if (!rows.length) {
    notify('Select at least one site first.', 'warn');
    return;
  }
  const picker = CLP_ROOT.getElementById('bulk-category');
  if (!picker.value) {
    notify('Choose a category to put them in first.', 'warn');
    return;
  }
  const id = picker.value === 'none' ? null : picker.value;
  const label = picker.options[picker.selectedIndex].textContent;
  const moving = rows.filter(function (row) { return (row.dataset.categoryId || '') !== (id || '') || row.dataset.drifted === 'true'; });
  if (!moving.length) {
    notify('Those sites are already there; nothing to change.', 'ok');
    return;
  }
  const accepted = await confirmAction({
    title: id
      ? 'Put ' + plural(rows.length, 'site') + ' in ' + label + '?'
      : 'Take ' + plural(rows.length, 'site') + ' out of their category?',
    text: id
      ? 'Their PHP-FPM pools are rewritten with the limits saved under that name, and PHP-FPM is reloaded.'
      : 'Their PHP-FPM pools go back to what CloudPanel writes for a new site.',
    details: [
      moving.length < rows.length ? moving.length + ' of the ' + rows.length + ' selected sites change; the rest are already there.' : '',
      'A reload does not interrupt requests that are already running.',
    ].filter(Boolean),
    confirmLabel: id ? 'Assign' : 'Remove',
    danger: !id,
  });
  if (!accepted) return;
  await send('/api/assign', {
    domains: rows.map(function (row) { return row.dataset.domain; }),
    categoryId: id,
  }, id
    ? plural(rows.length, 'site') + ' now follow ' + label + '.'
    : plural(rows.length, 'site') + ' are back on the CloudPanel limits.');
}

// Drift is what a PHP version change leaves behind: CloudPanel rewrites the
// pool file from its own template, and the category is no longer what runs.
// Repair fixes it within fifteen minutes; this is that same fix, now.
async function repairDrifted() {
  const groups = new Map();
  siteRows().forEach(function (row) {
    if (row.dataset.drifted !== 'true' || !row.dataset.categoryId) return;
    if (!groups.has(row.dataset.categoryId)) groups.set(row.dataset.categoryId, []);
    groups.get(row.dataset.categoryId).push(row.dataset.domain);
  });
  if (!groups.size) return;
  clearNotice();
  hold(true);
  const failures = [];
  let repaired = 0;
  let html = null;
  for (const entry of groups) {
    try {
      const reply = await call('/api/assign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domains: entry[1], categoryId: entry[0] }),
      });
      html = reply.html;
      const written = (reply.data || {}).failures || [];
      written.forEach(function (failure) { failures.push(failure); });
      repaired += entry[1].length - written.length;
    } catch (error) {
      failures.push(categoryLabel(entry[0]) + ': ' + error.message);
    }
  }
  const flash = withFailures(plural(repaired, 'site') + ' are back on the limits of their category.', failures);
  if (html !== null) paintResources(html);
  hold(false);
  notify(flash.message, flash.kind);
}

followStorage();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', paintFleetSelection);
} else {
  paintFleetSelection();
}
