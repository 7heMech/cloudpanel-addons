// A click on a row opens it, and after Select it picks it. Goes before
// the script of fleet-row-selection, which holds the selection and calls
// paintPicking whenever that changes, first as it loads. Held here, so a repaint keeps it.
let fleetPicking = false;

function setPicking(on) {
  fleetPicking = on;
  if (!on) {
    selectedRows().forEach(function (row) { row.querySelector('.site-checkbox').checked = false; });
    CLP_ROOT.querySelectorAll('.pick-basket select').forEach(function (select) { select.selectedIndex = 0; });
  }
  paintFleetSelection();
  const first = on ? shownSiteRows().find(function (row) { return !row.hidden; })?.querySelector('.site-checkbox') : CLP_ROOT.getElementById('pick-start');
  if (first) first.focus({ preventScroll: true });
}

function paintPicking(picked) {
  // A summary says something only while not every site is listed.
  const summary = CLP_ROOT.getElementById('fleet-summary');
  if (summary) summary.hidden = summary.textContent === summary.dataset.all;
  const head = CLP_ROOT.querySelector('.lines-head[data-picking]');
  if (!head) return;
  const basket = head.querySelector('.pick-basket');
  head.closest('.card').classList.toggle('is-picking', fleetPicking);
  head.querySelector('.pick-idle').hidden = fleetPicking;
  basket.hidden = !fleetPicking;
  // While picking, a row's own controls are out of the way of the keyboard too.
  siteRows().forEach(function (row) {
    row.querySelectorAll('a, button, select, .switch input').forEach(function (control) { control.tabIndex = fleetPicking ? -1 : 0; });
  });
  // The page keeps room at the bottom for the bar back to Setup while that is there.
  basket.style.setProperty('--pick-bottom', document.body.style.paddingBottom || '0px');
  basket.querySelector('.pick-count').textContent = head.querySelector('[role="status"]').textContent = fleetPicking ? picked + ' selected' : '';
}

// A row that opens a page hands it the address of its list, and that page's link back
// (`data-list-back`, naming the site) goes there: to the same search, filters and sort.
CLP_ROOT.addEventListener('click', function (event) {
  const link = event.target.closest && event.target.closest('a.line-open');
  // Opened in another tab, it leaves the list open in this one.
  if (!link || !fleetAddress || event.ctrlKey || event.metaKey || event.shiftKey) return;
  try { sessionStorage.setItem('clp-list', JSON.stringify([link.textContent, location.pathname, location.search + location.hash])); } catch (error) {}
});

// Taken once, and kept with this step of the browser's history: a reload still
// has it, and the same page reached another way later does not. A repaint asks again.
function linkBackToList() {
  const link = CLP_ROOT.querySelector('a[data-list-back]');
  if (!link) return;
  try {
    const [site, path, rest] = JSON.parse(sessionStorage.getItem('clp-list') || '[]');
    sessionStorage.removeItem('clp-list');
    if (site === link.dataset.listBack && path.replace(/\/$/, '') === link.pathname.replace(/\/$/, '')) history.replaceState({ list: path + rest }, '');
    if (history.state && history.state.list) link.href = history.state.list;
  } catch (error) {}
}
linkBackToList();

// By script, since Safari does not let a link in a table cover its whole row.
CLP_ROOT.addEventListener('click', function (event) {
  const row = event.target.closest && event.target.closest('.line-table tbody tr');
  if (!row || event.defaultPrevented || event.target.closest('a, button, input, select, label')) return;
  const picking = row.closest('.is-picking');
  const target = row.querySelector(picking ? '.site-checkbox' : '.line-open');
  // A click with Shift selects the text up to it, which is not what it is for here.
  if (!target || (!picking && !event.shiftKey && String(window.getSelection()))) return;
  if (target.href && (event.ctrlKey || event.metaKey)) window.open(target.href);
  else if (event.shiftKey && !picking) target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
  else target.click();
  // Its window would mark Close as if it was reached by keyboard, since the press was not on a control.
  const close = CLP_ROOT.querySelector('dialog[open] .dialog-cancel:focus-visible');
  if (close) {
    close.closest('dialog').tabIndex = -1;
    close.closest('dialog').focus();
  }
});

// Before the menus hear it: the Escape that closes one is not for the picked rows.
document.addEventListener('keydown', function (event) {
  const target = event.composedPath()[0];
  if (!fleetPicking || !(target instanceof Element) || CLP_ROOT.querySelector('dialog[open], #fleet-show[open], :is(#clp-addons-button, #clp-account-button, .section-pick)[aria-expanded="true"]')) return;
  if (event.key === 'Escape' && !target.matches('select, input:not([type="checkbox"]), textarea')) setPicking(false);
  if (event.key === 'Enter' && target.matches('.site-checkbox')) {
    event.preventDefault();
    target.click();
  }
}, true);
