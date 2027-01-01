function siteRows() {
  return Array.from(CLP_ROOT.querySelectorAll('tr[data-domain]'));
}

// The selectable rows search and filter leave, including those a phone holds
// back until Show all: Select all and the bulk actions reach every one of them.
function shownSiteRows() {
  return siteRows().filter(function (row) { return isShownRow(row, row.querySelector('.site-checkbox')); });
}

function isShownRow(row, box) {
  return box && canTick(box) && (!row.hidden || row.hasAttribute('data-cut'));
}

/** While `busy` holds every checkbox disabled, `clpHeld` says which ones really are. */
function canTick(box) {
  const held = box.dataset && box.dataset.clpHeld;
  return held === undefined ? !box.disabled : held === '0';
}

/** While `busy` holds a control, this is what it goes back to. */
function setDisabled(control, off) {
  if (control.dataset && control.dataset.clpHeld !== undefined) control.dataset.clpHeld = off ? '1' : '0';
  else control.disabled = off;
}

function selectedRows() {
  return siteRows().filter(function (row) {
    const box = row.querySelector('.site-checkbox');
    return box && box.checked;
  });
}

function selectAllSites(checked, repaint) {
  shownSiteRows().forEach(function (row) { row.querySelector('.site-checkbox').checked = checked; });
  (repaint || paintFleetSelection)();
}

function toggleAllSites(repaint) {
  selectAllSites(selectedRows().length < shownSiteRows().length, repaint);
}

function toggleSiteSelection(event, row, repaint) {
  const target = event.target;
  if (target && target !== row && target.closest && target.closest('input, button, a, label, select, textarea, details')) return;
  if (event.type === 'keydown') {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
  }
  const box = row.querySelector('.site-checkbox');
  if (!box || box.disabled) return;
  box.checked = !box.checked;
  // On a phone the buttons that show push the list down; the row stays under the finger.
  const top = row.getBoundingClientRect().top;
  (repaint || paintFleetSelection)();
  window.scrollBy(0, row.getBoundingClientRect().top - top);
}

/** `data-needs-selection` is on each control that acts on the selected sites. */
function paintFleetSelection(known) {
  let shown = 0;
  let chosen = 0;
  (Array.isArray(known) ? known : siteRows()).forEach(function (row) {
    const box = row.querySelector('.site-checkbox');
    const checked = Boolean(box && box.checked);
    // Only a row a click can tick is drawn and read out as one.
    if (box && canTick(box)) row.setAttribute('aria-selected', String(checked));
    else row.removeAttribute('aria-selected');
    if (checked) chosen++;
    if (isShownRow(row, box)) shown++;
  });
  CLP_ROOT.querySelectorAll('[data-needs-selection]').forEach(function (control) { setDisabled(control, chosen === 0); });
  const start = CLP_ROOT.getElementById('pick-start');
  if (start) setDisabled(start, shown === 0);
  const allBtn = CLP_ROOT.getElementById('select-all-btn');
  if (allBtn) {
    setDisabled(allBtn, shown === 0);
    allBtn.textContent = shown > 0 && chosen === shown ? 'Deselect all' : 'Select all';
  }
  paintPicking(chosen);
}

// On a phone a long list shows only its first ten sites until the rest are
// asked for, so what the page has below the list stays a short scroll away.
// A page without the Show all button (#fleet-more) shows every site.
let fleetPhone = null;
let fleetShowAll = false;

function showAllSites() {
  fleetShowAll = true;
  filterFleet();
}

function fleetPhoneQuery() {
  if (!fleetPhone) {
    fleetPhone = window.matchMedia('(max-width: 940px)');
    fleetPhone.addEventListener('change', filterFleet);
  }
  return fleetPhone;
}

// Other long lists, each a `tbody[data-phone-cut]` with its own Show all
// button (`phoneMoreHtml`), get the same ten-row cut; the ids shown in full.
const fleetCutOpen = new Set();

function showAllRows(id) {
  fleetCutOpen.add(id);
  cutPhoneLists();
}

function cutPhoneLists() {
  CLP_ROOT.querySelectorAll('tbody[data-phone-cut]').forEach(function (body) {
    const id = body.dataset.phoneCut;
    const cut = fleetPhoneQuery().matches && !fleetCutOpen.has(id) ? 10 : Infinity;
    Array.prototype.forEach.call(body.rows, function (row, index) { row.hidden = index >= cut; });
    const more = CLP_ROOT.querySelector('[data-phone-more="' + id + '"]');
    if (more) more.hidden = body.rows.length <= cut;
  });
}

// Held in script rather than in the markup, so a repaint, which replaces the
// markup, sorts and filters its new rows the same way.
let fleetSort = null;
let fleetShown = [];
let fleetFind = null;
let fleetQuery = null;
const fleetOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// The search, the filters and the sort are in the address too, as `find`, `show`
// and `sort`, so a reload, Back and a shared link open the same list. A page
// inside CloudPanel's own leaves the address alone: it is the panel's.
const fleetAddress = typeof CLP_MOUNT === 'undefined';

function readFleetAddress(moved) {
  const params = new URLSearchParams(location.search);
  const find = CLP_ROOT.getElementById('fleet-find');
  const sort = params.get('sort') || '';
  // As the page loads, what was typed before this ran stays.
  if (find && (moved || params.has('find'))) find.value = params.get('find') || '';
  fleetShown = params.getAll('show');
  fleetSort = sort ? { key: sort.replace(/^-/, ''), dir: sort[0] === '-' ? -1 : 1 } : null;
  fleetFind = null;
}

/** Only what the list follows is kept, so a filter or a column the page no longer has goes. */
function writeFleetAddress(find, shown) {
  const heads = fleetHeads();
  if (!fleetAddress || !(heads.length || CLP_ROOT.getElementById('fleet-find'))) return;
  const mine = new URLSearchParams();
  if (find) mine.append('find', find);
  shown.forEach(function (word) { mine.append('show', word); });
  if (fleetSort && heads.some(function (th) { return th.dataset.sort === fleetSort.key; })) {
    mine.append('sort', (fleetSort.dir < 0 ? '-' : '') + fleetSort.key);
  }
  const query = location.search.slice(1).split('&')
    .filter(function (part) { return part && !/^(find|show|sort)(=|$)/.test(part); })
    .concat(mine.toString() || []).join('&');
  if (query === location.search.slice(1)) return;
  // Safari refuses more than a hundred of these in a short while; the next key press tries again.
  try { history.replaceState(history.state, '', location.pathname + (query && '?' + query) + location.hash); } catch (error) {}
}

function fleetHeads() {
  return Array.prototype.slice.call(CLP_ROOT.querySelectorAll('th[data-sort]'));
}

function sortFleetBy(key) {
  fleetSort = { key: key, dir: fleetSort && fleetSort.key === key ? -fleetSort.dir : 1 };
  filterFleet();
}

function sortFleet() {
  const heads = fleetHeads();
  heads.forEach(function (th) {
    th.tabIndex = 0;
    th.onclick = function () { sortFleetBy(th.dataset.sort); };
    th.onkeydown = function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      sortFleetBy(th.dataset.sort);
    };
    th.setAttribute('aria-sort', fleetSort && th.dataset.sort === fleetSort.key ? (fleetSort.dir > 0 ? 'ascending' : 'descending') : 'none');
  });
  const head = fleetSort && heads.find(function (th) { return th.dataset.sort === fleetSort.key; });
  const rows = siteRows();
  // Back to an address without a sort needs the order the rows came in.
  if (!head && !rows.some(function (row) { return row.clpPlace !== undefined; })) return;
  rows.forEach(function (row, index) { if (row.clpPlace === undefined) row.clpPlace = index; });
  const place = function (row) { row.parentNode.appendChild(row); };
  if (!head) return rows.sort(function (a, b) { return a.clpPlace - b.clpPlace; }).forEach(place);
  const key = fleetSort.key;
  const value = function (row) {
    if (key === 'domain') return row.dataset.domain;
    if (row.hasAttribute('data-sort-' + key)) return row.getAttribute('data-sort-' + key);
    const cell = row.cells[head.cellIndex];
    return cell ? cell.textContent.trim() : '';
  };
  const dir = fleetSort.dir;
  rows.sort(function (a, b) {
    const left = value(a);
    const right = value(b);
    if (left !== right && (!left || !right)) return left ? -1 : 1;
    return dir * fleetOrder.compare(left, right) || a.dataset.domain.localeCompare(b.dataset.domain);
  }).forEach(place);
}

function pickFleetFilter() {
  fleetShown = Array.prototype.map.call(CLP_ROOT.querySelectorAll('#fleet-show input:checked'), function (box) { return box.value; });
  filterFleet();
}

function clearFleetFilters() {
  fleetShown = [];
  const menu = CLP_ROOT.getElementById('fleet-show');
  if (menu) menu.open = false;
  filterFleet();
}

function paintFleetFilters() {
  const groups = {};
  const boxes = Array.prototype.slice.call(CLP_ROOT.querySelectorAll('#fleet-show input[type="checkbox"]'));
  const ticked = boxes.filter(function (box) {
    box.checked = fleetShown.indexOf(box.value) !== -1;
    if (box.checked) (groups[box.dataset.group] = groups[box.dataset.group] || []).push(box.value);
    return box.checked;
  });
  const label = CLP_ROOT.getElementById('fleet-show-label');
  if (label) label.textContent = ticked.length === 0 ? 'All sites' : ticked.length === 1 ? ticked[0].parentNode.textContent.trim() : ticked.length + ' filters';
  const menu = CLP_ROOT.getElementById('fleet-show');
  if (menu) menu.classList.toggle('is-filtering', ticked.length > 0);
  return Object.keys(groups).map(function (group) { return groups[group]; });
}

/**
 * A row search or filter hides is also deselected, so a bulk action never
 * reaches a site the list leaves out; one past the ten-site cut on a phone
 * stays selectable, marked `data-cut`.
 */
function filterFleet() {
  const find = CLP_ROOT.getElementById('fleet-find');
  const show = CLP_ROOT.getElementById('fleet-show');
  const typed = find ? find.value.trim() : '';
  const query = typed.toLowerCase();
  // A changed search is a keystroke in the same input, which leaves the rows in their order.
  if (!find || find !== fleetFind || query === fleetQuery) {
    sortFleet();
    cutPhoneLists();
  }
  fleetFind = find;
  fleetQuery = query;
  const groups = paintFleetFilters();
  writeFleetAddress(typed, groups.flat());
  if (!find && !show) return paintFleetSelection();
  const more = CLP_ROOT.getElementById('fleet-more');
  const cut = more && fleetPhoneQuery().matches && !fleetShowAll ? 10 : Infinity;
  const rows = siteRows();
  let matched = 0;
  rows.forEach(function (row) {
    const words = ' ' + (row.dataset.show || '') + ' ';
    const matches = (!query || (row.dataset.find || row.dataset.domain).toLowerCase().indexOf(query) !== -1)
      && groups.every(function (group) { return group.some(function (word) { return words.indexOf(' ' + word + ' ') !== -1; }); });
    if (matches) matched++;
    row.hidden = !matches || matched > cut;
    row.toggleAttribute('data-cut', matches && matched > cut);
    if (!matches) {
      const box = row.querySelector('.site-checkbox');
      if (box) box.checked = false;
    }
  });
  const summary = CLP_ROOT.getElementById('fleet-summary');
  if (summary) summary.textContent = query || groups.length ? matched + ' of ' + plural(rows.length, 'site') : summary.dataset.all;
  const none = CLP_ROOT.getElementById('fleet-none');
  if (none) none.hidden = matched > 0;
  if (more) {
    more.hidden = matched <= cut;
    more.querySelector('button').textContent = 'Show all ' + plural(matched, 'site');
  }
  paintFleetSelection(rows);
}

if (fleetAddress) {
  readFleetAddress();
  window.addEventListener('popstate', function () {
    readFleetAddress(true);
    filterFleet();
  });
}
filterFleet();
