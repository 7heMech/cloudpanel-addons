function dnsmGo(view) {
  const url = new URL(location.href);
  url.searchParams.set('view', view);
  location.href = url.href;
}

function dnsmReadyToAssign() {
  CLP_ROOT.getElementById('assign-selected').disabled = !CLP_ROOT.getElementById('bulk-http').value && !CLP_ROOT.getElementById('bulk-mail').value;
}

/** The checkbox is the one stop for the keyboard; a click anywhere on its row reaches it. */
function dnsmPaintPicked() {
  const card = CLP_ROOT.querySelector('.dns-site-card');
  const rows = siteRows();
  const count = selectedRows().length;
  rows.forEach(function (row) { row.removeAttribute('tabindex'); });
  card.classList.toggle('has-picked', count > 0);
  card.querySelector('.dnsm-idle').hidden = count > 0;
  card.querySelector('.dnsm-basket').hidden = count === 0;
  card.querySelector('.dnsm-picked').textContent = count ? count + ' selected' : '';
  card.querySelector('[data-pick-all]').hidden = count >= shownSiteRows().length;
  const summary = CLP_ROOT.getElementById('fleet-summary');
  if (summary) summary.hidden = summary.textContent === summary.dataset.all;
}

function dnsmClear() {
  const first = selectedRows()[0];
  selectAllSites(false);
  if (first) first.querySelector('.site-checkbox').focus({ preventScroll: true });
}

function dnsmPick(domains) {
  siteRows().forEach(function (row) { if (domains.indexOf(row.dataset.domain) >= 0) row.querySelector('.site-checkbox').checked = true; });
  paintFleetSelection();
}

function dnsmPickSite(event, item) {
  const box = item.querySelector('.dnsm-pick');
  if (event.target !== box) box.checked = !box.checked;
  dnsmPaintGroup(item.closest('details'));
}

function dnsmPaintGroup(group) {
  const count = group.querySelectorAll('.dnsm-pick:checked').length;
  const scope = group.querySelector('.dnsm-scope');
  group.querySelector('[data-each]').hidden = count === 1;
  scope.textContent = count ? 'Only for ' + (count === 1 ? 'this site.' : 'these ' + count + ' sites.') : scope.dataset.all;
}

function dnsmReady() {
  const paint = paintFleetSelection;
  paintFleetSelection = function (rows) { paint(rows); dnsmPaintPicked(); };
  paintFleetSelection();
  const show = dnsShowSite;
  dnsShowSite = function (domain) {
    show(domain);
    const says = { missing: 'None', none: 'p=none, only reported', reject: "p=reject, the domain's own", hosted: 'Hosted elsewhere', inherited: 'From its zone' };
    CLP_ROOT.querySelector('#dns-site-body .dns-facts').insertAdjacentHTML('beforeend', '<dt>DMARC</dt><dd>' + says[dnsmData.dmarc[domain]] + '</dd>');
  };
}
