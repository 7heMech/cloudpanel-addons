// Rows picked with a click, with no checkbox to see. The script of
// fleet-row-selection has to be on the page too: it holds the selection and
// calls this whenever that changes. A row's checkbox is still there for the
// keyboard and screen readers, and is the row's one stop.
function paintPicking(picked, shown) {
  const head = CLP_ROOT.querySelector('.pick-head[data-picking]');
  if (!head) return;
  const basket = head.querySelector('.pick-basket');
  head.closest('.card').classList.toggle('has-picked', picked > 0);
  head.querySelector('.pick-idle').hidden = picked > 0;
  basket.hidden = picked === 0;
  // The page keeps room at the bottom for the bar back to Setup while that is there.
  basket.style.setProperty('--pick-bottom', document.body.style.paddingBottom || '0px');
  basket.querySelector('.pick-count').textContent = head.querySelector('[role="status"]').textContent = picked ? picked + ' selected' : '';
  const all = basket.querySelector('[data-pick-all]');
  // Hiding the focused button would drop the focus.
  if (picked >= shown && CLP_ROOT.activeElement === all) all.nextElementSibling.focus();
  all.hidden = picked >= shown;
  // The head has the number of sites, so a summary says something only while it differs.
  const summary = CLP_ROOT.getElementById('fleet-summary');
  if (summary) summary.hidden = summary.textContent === summary.dataset.all;
}

function clearPicked() {
  const first = selectedRows()[0];
  selectedRows().forEach(function (row) { row.querySelector('.site-checkbox').checked = false; });
  paintFleetSelection();
  if (first && !first.hidden) first.querySelector('.site-checkbox').focus({ preventScroll: true });
}

document.addEventListener('keydown', function (event) {
  const target = event.composedPath()[0];
  if (!(target instanceof Element) || CLP_ROOT.querySelector('dialog[open]')) return;
  if (event.key === 'Escape' && !target.matches('select, input:not([type="checkbox"]), textarea') && selectedRows().length) clearPicked();
  if (event.key === 'Enter' && target.matches('.site-checkbox')) {
    event.preventDefault();
    target.click();
  }
});
