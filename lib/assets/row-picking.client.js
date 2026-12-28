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
  const head = CLP_ROOT.querySelector('.lines-head[data-picking]');
  if (!head) return;
  const basket = head.querySelector('.pick-basket');
  head.closest('.card').classList.toggle('is-picking', fleetPicking);
  head.querySelector('.pick-idle').hidden = fleetPicking;
  basket.hidden = !fleetPicking;
  // While picking, a row's own controls are out of the way of the keyboard too.
  siteRows().forEach(function (row) {
    row.querySelectorAll('a, button, select').forEach(function (control) { control.tabIndex = fleetPicking ? -1 : 0; });
  });
  // The page keeps room at the bottom for the bar back to Setup while that is there.
  basket.style.setProperty('--pick-bottom', document.body.style.paddingBottom || '0px');
  basket.querySelector('.pick-count').textContent = head.querySelector('[role="status"]').textContent = fleetPicking ? picked + ' selected' : '';
  // The head has the number of sites, so a summary says something only while it differs.
  const summary = CLP_ROOT.getElementById('fleet-summary');
  if (summary) summary.hidden = summary.textContent === summary.dataset.all;
}

// By script, since Safari does not let a link in a table cover its whole row.
CLP_ROOT.addEventListener('click', function (event) {
  const row = event.target.closest && event.target.closest('.line-table tbody tr');
  if (!row || event.defaultPrevented || event.target.closest('a, button, input, select, label')) return;
  const picking = row.closest('.is-picking');
  const target = row.querySelector(picking ? '.site-checkbox' : '.line-open');
  if (!target || (!picking && String(window.getSelection()))) return;
  if (target.href && (event.ctrlKey || event.metaKey)) window.open(target.href);
  else target.click();
});

// Before the menus hear it: the Escape that closes one is not for the picked rows.
document.addEventListener('keydown', function (event) {
  const target = event.composedPath()[0];
  if (!fleetPicking || !(target instanceof Element) || CLP_ROOT.querySelector('dialog[open], #fleet-show[open], #clp-addons-button[aria-expanded="true"], #clp-account-button[aria-expanded="true"]')) return;
  if (event.key === 'Escape' && !target.matches('select, input:not([type="checkbox"]), textarea')) setPicking(false);
  if (event.key === 'Enter' && target.matches('.site-checkbox')) {
    event.preventDefault();
    target.click();
  }
}, true);
