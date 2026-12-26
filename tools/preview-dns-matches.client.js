function dnsmGo(view) {
  const url = new URL(location.href);
  url.searchParams.set('view', view);
  url.searchParams.delete('ask-all');
  location.href = url.href;
}

function dnsmFit(domain) {
  return dnsmData.fits.find(function (fit) { return fit.domain === domain; });
}

function dnsmMatches() {
  const chosen = dnsmData.variant === '1' ? selectedRows().map(function (row) { return row.dataset.domain; }) : [];
  if (chosen.length) return dnsmData.fits.filter(function (fit) { return fit.state === 'match' && chosen.indexOf(fit.domain) >= 0; });
  const off = Array.from(CLP_ROOT.querySelectorAll('.dnsm-group input:not(:checked)')).map(function (box) { return box.closest('.dnsm-group').querySelector('strong').textContent; });
  return dnsmData.fits.filter(function (fit) { return fit.state === 'match' && off.indexOf(fit.names) < 0; });
}

async function dnsmConfirm(fits) {
  const one = fits.length === 1;
  const lacking = fits.filter(function (fit) { return fit.mail && fit.dmarc === 'missing'; }).length;
  const details = [dnsmData.start];
  if (lacking) {
    details.push((one ? 'It has' : plural(lacking, 'site') + (lacking === 1 ? ' has' : ' have')) + ' no DMARC. ' +
      (dnsmData.automatic ? 'It is added now.' : 'It is added once DNS is Automatic.'));
  }
  const accepted = await confirmAction({
    title: one ? 'Use ' + fits[0].names + ' for ' + fits[0].domain + '?' : 'Use matching profiles for ' + plural(fits.length, 'site') + '?',
    text: (one ? 'Its records already match' : 'Their records already match') + (lacking && dnsmData.automatic ? '.' : ', so nothing in Cloudflare changes now.'),
    details: details,
    confirmLabel: one ? 'Use' : 'Use matching profiles',
  });
  if (accepted) dnsmGo('taken');
}

function dnsmUseAll() { dnsmConfirm(dnsmMatches()); }

function dnsmPick() {
  const count = dnsmMatches().length;
  const use = CLP_ROOT.querySelector('.dnsm-use');
  use.disabled = !count;
  use.textContent = count ? 'Use for ' + plural(count, 'site') : 'Choose a group';
}

function dnsmOpen(title, text, html, buttons) {
  CLP_ROOT.getElementById('dnsm-heading').textContent = title;
  CLP_ROOT.getElementById('dnsm-text').textContent = text;
  CLP_ROOT.getElementById('dnsm-body').innerHTML = html;
  CLP_ROOT.getElementById('dnsm-actions').innerHTML = buttons.map(function (button) {
    return '<button class="btn' + (button.primary ? ' btn-primary' : '') + '" type="button" onclick="' + button.run + '">' + escHtml(button.label) + '</button>';
  }).join('');
  openDialog('dnsm-dialog', 'dns-dialog-error');
}

const DNSM_CLOSE = "this.closest('dialog').close()";

function dnsmCompare(domain) {
  const fit = dnsmFit(domain);
  dnsmOpen(domain, 'Nearly matches ' + fit.nearProfile + ': ' + fit.near + '.',
    planChangesHtml(fit.changes, 'dns') + '<p class="hint">' + (dnsmData.automatic
      ? 'These are written now. From then on, DNS puts back later edits to this site\'s records.'
      : 'Nothing is written until DNS is Automatic.') + '</p>',
    [{ label: 'Not now', run: DNSM_CLOSE }, { label: 'Use ' + fit.names, run: "dnsmGo('taken')", primary: true }]);
}

function dnsmCompareGroup(index) {
  const group = dnsmData.groups[index];
  const first = group.fits[0];
  const many = group.fits.length > 1;
  const generic = first.changes.map(function (change) {
    return Object.assign({}, change, { subject: change.subject.replace(first.domain, '{domain}') });
  });
  const names = group.fits.slice(0, many && group.fits.length < 4 ? 3 : 2).map(function (fit) { return fit.domain; });
  const rest = group.fits.length - names.length;
  const listed = rest ? names.join(', ') + ' and ' + rest + ' more' : names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0];
  const missing = first.changes.every(function (change) { return change.action === 'create'; });
  const choice = function (value, title, text, checked) {
    return '<label class="dnsm-choice"><input type="radio" name="dnsm-choice" value="' + value + '"' + (checked ? ' checked' : '') + '><span><strong>' + escHtml(title) + '</strong><span class="hint">' + escHtml(text) + '</span></span></label>';
  };
  dnsmOpen(group.title,
    listed + (many ? ' differ in the same way.' : ' differs in this.'),
    '<div class="dnsm-changes">' + planChangesHtml(generic, 'dns') + '</div>' +
    choice('use', 'Use ' + first.names, (missing ? 'Adds ' : 'Changes ') + plural(first.changes.length, 'record') + (many ? ' for each site' : '') +
      (dnsmData.automatic ? ' now.' : ' once DNS is Automatic.'), true) +
    choice('copy', 'Keep their records', 'Saves them as a new profile. Nothing in Cloudflare changes.') +
    choice('leave', 'Leave unmanaged', 'DNS does not touch ' + (many ? 'them.' : 'it.')),
    [{ label: 'Cancel', run: DNSM_CLOSE }, { label: many ? 'Apply to ' + plural(group.fits.length, 'site') : 'Apply', run: "dnsmGo('taken')", primary: true }]);
}

function dnsmReady() {
  CLP_ROOT.querySelectorAll('[data-changes]').forEach(function (slot) {
    slot.innerHTML = planChangesHtml(dnsmFit(slot.dataset.changes).changes, 'dns');
  });
  const show = dnsShowSite;
  dnsShowSite = function (domain) {
    show(domain);
    const says = { missing: 'None yet', none: 'Monitor only (p=none)', reject: 'Reject (p=reject), its own, kept', hosted: 'Hosted elsewhere, kept', inherited: 'From its zone' };
    CLP_ROOT.querySelector('#dns-site-body .dns-facts').insertAdjacentHTML('beforeend', '<dt>DMARC</dt><dd>' + says[dnsmFit(domain).dmarc] + '</dd>');
  };
  if (dnsmData.variant !== '1') return;
  const paint = paintFleetSelection;
  paintFleetSelection = function () {
    paint();
    const use = CLP_ROOT.querySelector('.dnsm-strip .dnsm-use');
    if (!use) return;
    const count = selectedRows().length;
    const matching = dnsmMatches().length;
    use.disabled = !matching;
    use.textContent = !count ? 'Use matching profiles' : 'Use for ' + matching + ' selected';
  };
  const render = dnsRenderRows;
  dnsRenderRows = function () {
    render();
    CLP_ROOT.querySelectorAll('#dns-rows [data-field="content"]').forEach(function (field) {
      if (!/^v=DMARC1/i.test(field.value)) return;
      field.closest('td').insertAdjacentHTML('beforeend', '<span class="hint dnsm-row-hint">Only where a domain has none. A stricter one stays.</span>');
    });
  };
}
