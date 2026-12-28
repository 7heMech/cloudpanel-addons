let smtpState = JSON.parse(CLP_ROOT.getElementById('smtp-state')?.textContent || '{}');

function smtpFields(form) {
  return Object.fromEntries(new FormData(form).entries());
}

/** `shown`: the page shows the result by itself, so it is only read out. A function is asked once the page is repainted. */
async function smtpPost(path, body, done, shown) {
  busy(true);
  try {
    // In line with the names being saved, so no reply shows an older state than the one before.
    const request = smtpNames.then(function () { return sendJson(path, body); });
    smtpNames = request.catch(function () {});
    const reply = await request;
    repaintView(CLP_ROOT.getElementById('smtp-root'), reply.html);
    smtpState = reply.data;
    smtpPaintPhone();
    smtpRefused.forEach(function (domain) { CLP_ROOT.getElementById('smtp-name-' + domain)?.setAttribute('aria-invalid', 'true'); });
    if (typeof shown === 'function' ? shown() : shown) announce(done);
    else notify(done, 'ok');
    return true;
  } catch (error) {
    notify(error.message, 'error');
    return false;
  } finally {
    busy(false);
  }
}

function smtpProfileName(id) {
  if (id === 'dont-send') return 'Discard';
  const profile = smtpState.profiles.find(function (item) { return item.id === id; });
  return profile ? profile.name : id;
}

// --- profiles ---------------------------------------------------------------

/** A saved password is kept only for the server and account it was saved for. */
function smtpSyncPassword() {
  const form = CLP_ROOT.getElementById('smtp-profile-form');
  const keeps = form.dataset.savedRelay !== '' && form.dataset.savedRelay ===
    JSON.stringify([form.elements.namedItem('host').value.trim().toLowerCase(), form.elements.namedItem('username').value]);
  const password = form.elements.namedItem('password');
  password.required = !keeps;
  password.placeholder = keeps ? 'Blank keeps the saved one' : '';
}

function smtpEditProfile(id) {
  const profile = id ? smtpState.profiles.find(function (item) { return item.id === id; }) : null;
  const form = CLP_ROOT.getElementById('smtp-profile-form');
  form.reset();
  form.elements.namedItem('id').value = profile ? profile.id : '';
  form.elements.namedItem('name').value = profile ? profile.name : '';
  form.elements.namedItem('host').value = profile ? profile.relay.host : '';
  form.elements.namedItem('port').value = profile ? profile.relay.port : 587;
  form.elements.namedItem('username').value = profile ? profile.relay.username : '';
  form.elements.namedItem('sender').value = profile ? profile.sender : 'noreply@{site}';
  form.dataset.savedRelay = profile ? JSON.stringify([profile.relay.host, profile.relay.username]) : '';
  form.querySelector('.smtp-from-help').open = false;
  smtpSyncPassword();
  CLP_ROOT.getElementById('smtp-profile-heading').textContent = profile ? 'Edit ' + profile.name : 'New profile';
  CLP_ROOT.getElementById('smtp-profile-delete').hidden = !profile;
  CLP_ROOT.getElementById('smtp-profile-dialog').showModal();
}

function smtpSaveProfile(event) {
  event.preventDefault();
  const fields = smtpFields(event.currentTarget);
  smtpPost('/api/profiles', {
    id: fields.id || null,
    name: fields.name,
    relay: { host: fields.host, port: Number(fields.port), username: fields.username, password: fields.password },
    sender: fields.sender,
  }, fields.id ? 'Saved ' + fields.name + '. Its sites use it now.' : 'Created ' + fields.name + '. Assign sites to it under Sites.');
}

async function smtpDeleteProfile(id) {
  const profile = smtpState.profiles.find(function (item) { return item.id === id; });
  const details = profile && profile.sites ? [plural(profile.sites, 'site') + ' in it ' + (profile.sites === 1 ? 'is' : 'are') + ' then no longer handled.'] : [];
  const accepted = await confirmAction({
    title: 'Delete ' + smtpProfileName(id) + '?',
    text: 'Its SMTP account and From are removed.',
    details: details,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (accepted) smtpPost('/api/profiles/delete', { id: id }, 'Deleted ' + smtpProfileName(id) + '.', !details.length);
}

async function smtpSetDefault(select) {
  const id = select.value || null;
  const saved = await smtpPost('/api/default', { profileId: id }, id === 'dont-send'
    ? "New sites' mail will be discarded. Existing sites are unchanged."
    : id ? 'New sites will relay through ' + smtpProfileName(id) + '. Existing sites are unchanged.'
    : "SMTP Relay will not handle new sites' mail. Existing sites are unchanged.");
  if (!saved) select.value = smtpState.defaultProfileId || '';
}

// --- sites ------------------------------------------------------------------

function smtpWhere(id) {
  return id === 'dont-send' ? 'is now discarded' : id ? 'now goes through ' + smtpProfileName(id) : 'is no longer handled';
}

async function smtpAssignRow(select) {
  const row = select.closest('tr[data-domain]');
  const id = select.value || null;
  const saved = await smtpPost('/api/assign', { domains: [row.dataset.domain], profileId: id },
    'Mail from ' + row.dataset.domain + ' ' + smtpWhere(id) + '.', function () { return rowShown(row.dataset.domain); });
  if (!saved) select.value = row.dataset.profileId || '';
}

async function smtpAssignSelected() {
  const rows = selectedRows();
  const picker = CLP_ROOT.getElementById('bulk-profile');
  if (!rows.length) return;
  if (!picker.value) return notify('Choose where their mail goes first.', 'warn');
  const id = picker.value === '-' ? null : picker.value;
  const moving = rows.filter(function (row) { return (row.dataset.profileId || '') !== (id || ''); });
  if (!moving.length) return notify('Those sites are already there; nothing to change.', 'ok');
  const accepted = await confirmAction({
    title: id === 'dont-send' ? 'Discard mail from ' + plural(moving.length, 'site') + '?'
      : id ? 'Send ' + plural(moving.length, 'site') + ' through ' + smtpProfileName(id) + '?'
      : 'Stop handling mail from ' + plural(moving.length, 'site') + '?',
    text: id === 'dont-send' ? 'Their mail is logged and never delivered.'
      : id ? 'Their mail goes through this profile\'s SMTP account from now on.' : 'SMTP Relay leaves their mail to this server from now on.',
    confirmLabel: id === 'dont-send' ? 'Discard' : id ? 'Assign' : 'Stop handling',
    danger: !id || id === 'dont-send',
  });
  if (!accepted) return;
  smtpPost('/api/assign', { domains: moving.map(function (row) { return row.dataset.domain; }), profileId: id },
    'Mail from ' + plural(moving.length, 'site') + ' ' + smtpWhere(id) + '.');
}

function smtpList(value) {
  return String(value || '').split(/[\s,]+/).map(function (part) { return part.replace(/\.$/, ''); }).filter(Boolean);
}

function smtpSite(domain) {
  return smtpState.sites.find(function (item) { return item.domain === domain; });
}

// --- phones: a site's controls are behind Edit ------------------------------

/** The site whose controls are open; the page keeps it over a redraw. */
let smtpOpened = '';

/** Opens this row and closes the one before, without moving it from under the finger. */
function smtpToggleRow(row, open = smtpOpened !== row.dataset.domain) {
  const before = row.getBoundingClientRect().top;
  smtpOpened = open ? row.dataset.domain : '';
  smtpPaintRows();
  window.scrollBy({ top: row.getBoundingClientRect().top - before, behavior: 'instant' });
}

function smtpPaintRows() {
  siteRows().forEach(function (row) {
    const open = row.dataset.domain === smtpOpened;
    const button = row.querySelector('.smtp-edit .btn');
    row.classList.toggle('is-open', open);
    button.textContent = open ? 'Close' : 'Edit';
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', button.textContent + ' ' + row.dataset.domain);
  });
}

/** A phone's selects have room for the profile's name only. */
function smtpPaintPhone() {
  const phone = fleetPhoneQuery().matches;
  CLP_ROOT.querySelectorAll('#bulk-profile option').forEach(function (option) {
    const full = option.dataset.full = option.dataset.full || option.textContent;
    option.textContent = !phone ? full : full === 'Choose where mail goes' ? 'Where mail goes' : full.replace(/^Relay through /, '').replace(' (never delivered)', '');
  });
  smtpPaintRows();
}

/** The count of sites says something only while it differs from the tab's, and the bar for picked sites stays above the one back to Setup. */
const smtpPaintSelection = paintFleetSelection;
paintFleetSelection = function (rows) {
  smtpPaintSelection(rows);
  const summary = CLP_ROOT.getElementById('fleet-summary');
  if (summary) summary.hidden = fleetPhoneQuery().matches && summary.textContent === summary.dataset.all;
  CLP_ROOT.getElementById('smtp-root')?.style.setProperty('--pick-bottom', document.body.style.paddingBottom || '0px');
};

// --- the From name, in the row ----------------------------------------------

let smtpNames = Promise.resolve();
/** The last name sent for each site, and the sites whose name was refused: a redraw in between knows neither. */
const smtpSent = {};
const smtpRefused = new Set();

/** Saves one after the other without redrawing, so the next one can be typed meanwhile. */
function smtpSaveName(input) {
  const domain = input.dataset.domain;
  const name = input.value.trim();
  if (name === input.dataset.saved) {
    smtpRefused.delete(domain);
    return input.removeAttribute('aria-invalid');
  }
  input.dataset.saved = smtpSent[domain] = name;
  smtpNames = smtpNames.then(async function () {
    // The page may have been redrawn since.
    const field = function () { return CLP_ROOT.getElementById(input.id) || input; };
    try {
      smtpState = (await sendJson('/api/grants', { domain: domain, fromName: name })).data;
      const now = field();
      const site = smtpSite(domain);
      const row = now.closest('tr');
      if (smtpSent[domain] === name) now.dataset.saved = name;
      if (now.value.trim() === name) delete now.dataset.keep;
      smtpRefused.delete(domain);
      now.removeAttribute('aria-invalid');
      row.dataset.sortFrom = (site.fromName + ' ' + site.sender).trim();
      row.querySelector('.smtp-sum-name').textContent = site.fromName ? ' · ' + site.fromName : '';
      now.nextElementSibling.classList.add('is-saved');
      setTimeout(function () { now.nextElementSibling.classList.remove('is-saved'); }, 2000);
      announce('Saved the From name for ' + domain);
    } catch (error) {
      const now = field();
      if (now.dataset.saved === name) now.dataset.saved = (smtpSite(domain) || {}).fromName || '';
      smtpRefused.add(domain);
      now.setAttribute('aria-invalid', 'true');
      // A closed row would hide which name was refused.
      if (!now.offsetParent) smtpToggleRow(now.closest('tr'), true);
      notify(domain + ': ' + error.message, 'error');
    }
  });
}

/** Enter saves and goes to the next site's name, opening its row on a phone; Shift+Enter to the one before; Escape puts back the saved one. */
function smtpNameKey(event) {
  const input = event.currentTarget;
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    input.value = (smtpSite(input.dataset.domain) || {}).fromName || '';
    smtpRefused.delete(input.dataset.domain);
    input.removeAttribute('aria-invalid');
  }
  if (event.key !== 'Enter') return;
  event.preventDefault();
  smtpSaveName(input);
  const shown = Array.from(CLP_ROOT.querySelectorAll('.smtp-name')).filter(function (item) { return !item.closest('tr').hidden; });
  const next = shown[shown.indexOf(input) + (event.shiftKey ? -1 : 1)];
  if (!next) return;
  if (fleetPhoneQuery().matches) smtpToggleRow(next.closest('tr'), true);
  next.focus();
  next.select();
}

// --- the domains a site also sends as ---------------------------------------

const SMTP_HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
let smtpDomains = [];
/** The marked suggestion, which Enter adds. */
let smtpActive = -1;

const smtpBare = function (name) { return name.replace(/^www\./, ''); };

/** Domains this site cannot be given, since a site or an account email outside its profile sends as them. */
function smtpTaken(domain) {
  const own = smtpSite(domain) || {};
  const others = smtpState.sites.filter(function (site) { return site.profileId !== own.profileId; });
  const server = smtpState.server && smtpState.server.profileId !== own.profileId ? [smtpState.server.domain] : [];
  return new Set(server.concat(...others.map(function (site) {
    return [site.domain, smtpBare(site.domain), (site.sender || '').split('@').pop()].concat(site.grants);
  })));
}

/** Domains to suggest: DNS zones and the sites of its profile. The domains this one is under come first. */
function smtpSuggestions(domain) {
  const not = new Set([domain, smtpBare(domain), ...smtpDomains, ...smtpTaken(domain)]);
  const above = function (name) { return domain.endsWith('.' + name) ? 0 : 1; };
  return Array.from(new Set(smtpState.zones.concat(smtpState.sites.map(function (site) { return smtpBare(site.domain); }))))
    .filter(function (name) { return !not.has(name); })
    .sort(function (a, b) { return above(a) - above(b) || (a < b ? -1 : 1); });
}

/** With nothing typed every suggestion, the likeliest first: the domains this site is under and what else is under those. Else what is typed, once it is a whole domain, then its matches. */
function smtpLikely(domain, typed) {
  const names = smtpSuggestions(domain);
  if (typed) {
    const found = names.filter(function (name) { return name !== typed && name.includes(typed); })
      .sort(function (a, b) { return b.startsWith(typed) - a.startsWith(typed); });
    if (SMTP_HOSTNAME.test(typed) && !smtpDomains.includes(typed) && !smtpTaken(domain).has(typed)) found.unshift(typed);
    return found;
  }
  const above = names.concat(smtpDomains).filter(function (name) { return domain.endsWith('.' + name); });
  const near = names.filter(function (name) { return above.some(function (parent) { return name === parent || name.endsWith('.' + parent); }); });
  return near.concat(names.filter(function (name) { return !near.includes(name); }));
}

/** The list under the field. */
function smtpPaintLikely(open) {
  const input = CLP_ROOT.getElementById('smtp-grants-domains');
  const list = CLP_ROOT.getElementById('smtp-likely');
  const domain = CLP_ROOT.getElementById('smtp-grants-form').elements.namedItem('domain').value;
  const typed = input.value.trim().toLowerCase().replace(/\.$/, '');
  // Several pasted at once are added as they are.
  const several = /[\s,]/.test(typed);
  const names = several ? [] : smtpLikely(domain, typed);
  const none = typed && !several && !names.length ? (smtpDomains.includes(typed) ? 'Already added' : smtpTaken(domain).has(typed) ? 'Another site sends as it' : 'Type the whole domain') : '';
  list.innerHTML = names.map(function (name, index) {
    return '<li role="option" id="smtp-likely-' + index + '" aria-selected="false" data-domain="' + escHtml(name) + '" onclick="smtpAddDomains([this.dataset.domain])">' + escHtml(name) + '</li>';
  }).join('') || (none ? '<li class="hint" role="option" aria-disabled="true">' + none + '</li>' : '');
  const show = Boolean(open && list.firstChild);
  if (list.matches(':popover-open') !== show) list.togglePopover(show);
  input.setAttribute('aria-expanded', String(show));
  smtpMarkLikely(show && typed && names.length && !smtpDomains.includes(typed) && !smtpTaken(domain).has(typed) ? 0 : -1);
  smtpPlaceLikely();
  list.scrollTop = 0;
}

/** Marks the one Enter adds. */
function smtpMarkLikely(index) {
  const input = CLP_ROOT.getElementById('smtp-grants-domains');
  const options = CLP_ROOT.querySelectorAll('#smtp-likely [data-domain]');
  smtpActive = index;
  options.forEach(function (option, at) { option.setAttribute('aria-selected', String(at === index)); });
  if (!options[index]) return input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-activedescendant', options[index].id);
  options[index].scrollIntoView({ block: 'nearest' });
}

/** Under the field, or over it where a phone's keyboard leaves more room there. */
function smtpPlaceLikely() {
  const list = CLP_ROOT.getElementById('smtp-likely');
  if (!list || !list.matches(':popover-open')) return;
  const input = CLP_ROOT.getElementById('smtp-grants-domains');
  const field = input.getBoundingClientRect();
  const view = window.visualViewport;
  const start = view ? view.offsetTop : 0;
  const under = start + (view ? view.height : window.innerHeight) - field.bottom - 12;
  const over = field.top - start - 12;
  const up = under < 140 && over > under;
  list.style.left = field.left + 'px';
  list.style.width = field.width + 'px';
  list.style.maxHeight = Math.min(up ? over : under, 280) + 'px';
  list.style.top = up ? 'auto' : field.bottom + 4 + 'px';
  list.style.bottom = up ? document.documentElement.clientHeight - field.top + 4 + 'px' : 'auto';
}

function smtpPaintDomains() {
  CLP_ROOT.getElementById('smtp-domains').innerHTML = smtpDomains.map(function (name) {
    return '<li><span>' + escHtml(name) + '</span><button type="button" data-domain="' + escHtml(name) + '" aria-label="Remove ' + escHtml(name) + '" onclick="smtpRemoveDomain(this.dataset.domain)">&times;</button></li>';
  }).join('');
}

/** The newest goes first, where it is seen however many there are. */
function smtpAddDomains(names) {
  smtpDomains = Array.from(new Set(names.concat(smtpDomains)));
  CLP_ROOT.getElementById('smtp-grants-domains').value = '';
  smtpPaintDomains();
  smtpPaintLikely(false);
  announce('Added ' + names.join(', '));
}

/** Adds what is typed when all of it is whole domains. False leaves it there to finish. */
function smtpAddTyped() {
  const input = CLP_ROOT.getElementById('smtp-grants-domains');
  const typed = smtpList(input.value.toLowerCase());
  if (typed.every(function (name) { return SMTP_HOSTNAME.test(name); })) {
    if (typed.length) smtpAddDomains(typed);
    return true;
  }
  input.setCustomValidity('Type the whole domain, such as example.com.');
  input.reportValidity();
  return false;
}

/** The focus goes to the next domain's button, else to the field, but on a phone not there, as that opens its keyboard. */
function smtpRemoveDomain(name) {
  const at = smtpDomains.indexOf(name);
  smtpDomains = smtpDomains.filter(function (domain) { return domain !== name; });
  smtpPaintDomains();
  announce('Removed ' + name);
  const left = CLP_ROOT.querySelectorAll('#smtp-domains button');
  if (left.length) left[Math.min(at, left.length - 1)].focus();
  else smtpFocusWindow();
}

/** A phone would open its keyboard over the domains for the field. */
function smtpFocusWindow() {
  CLP_ROOT.getElementById(window.matchMedia('(hover: hover)').matches ? 'smtp-grants-domains' : 'smtp-grants-dialog').focus();
}

function smtpDomainTyped(event) {
  event.currentTarget.setCustomValidity('');
  smtpPaintLikely(true);
}

/** Arrows go through the list and Enter adds the marked one, or saves once nothing is typed or marked. Escape closes the list first. */
function smtpDomainKey(event) {
  if (event.isComposing) return;
  const list = CLP_ROOT.getElementById('smtp-likely');
  const open = list.matches(':popover-open');
  const options = list.querySelectorAll('[data-domain]');
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!open) smtpPaintLikely(true);
    const count = list.querySelectorAll('[data-domain]').length;
    if (count) smtpMarkLikely(event.key === 'ArrowDown' ? (smtpActive + 1) % count : (smtpActive <= 0 ? count : smtpActive) - 1);
  } else if (event.key === 'Escape' && open) {
    event.preventDefault();
    event.stopPropagation();
    smtpPaintLikely(false);
  } else if (event.key === 'Enter' && open && options[smtpActive]) {
    event.preventDefault();
    smtpAddDomains([options[smtpActive].dataset.domain]);
  } else if (event.key === 'Enter' && event.currentTarget.value.trim()) {
    event.preventDefault();
    smtpAddTyped();
  }
}

function smtpEditGrants(domain) {
  const input = CLP_ROOT.getElementById('smtp-grants-domains');
  CLP_ROOT.getElementById('smtp-grants-form').elements.namedItem('domain').value = domain;
  input.value = '';
  input.setCustomValidity('');
  smtpDomains = ((smtpSite(domain) || {}).grants || []).slice();
  CLP_ROOT.getElementById('smtp-grants-site').textContent = domain;
  smtpPaintDomains();
  CLP_ROOT.getElementById('smtp-grants-dialog').showModal();
  smtpFocusWindow();
}

function smtpSaveGrants(event) {
  event.preventDefault();
  if (!smtpAddTyped()) return;
  const domain = event.currentTarget.elements.namedItem('domain').value;
  smtpPost('/api/grants', { domain: domain, domains: smtpDomains }, 'Saved the domains for ' + domain + '.');
}

// --- test -------------------------------------------------------------------

function smtpOpenTest(domain) {
  const form = CLP_ROOT.getElementById('smtp-test-form');
  form.elements.namedItem('domain').value = domain;
  CLP_ROOT.getElementById('smtp-test-heading').textContent = 'Send a test from ' + domain;
  CLP_ROOT.getElementById('smtp-test-result').hidden = true;
  CLP_ROOT.getElementById('smtp-test-dialog').showModal();
}

/** What Postfix did with the test, and what the profile's From made of the one the app asked for. */
function smtpTestOutcome(data) {
  const delivery = data.delivery || { state: 'queued', detail: '' };
  const verdict = {
    sent: ['tone-ok', 'Delivered', 'The SMTP server accepted it.'],
    deferred: ['tone-warn', 'Deferred', delivery.detail],
    bounced: ['tone-bad', 'Refused', delivery.detail],
    queued: ['', 'Still queued', 'Postfix has not tried it yet.'],
  }[delivery.state];
  const from = data.sender === data.requested ? 'Sent as ' + data.sender + '.'
    : 'The app asked for ' + data.requested + ' and it was sent as ' + data.sender + (data.replyTo ? ', with Reply-To ' + data.replyTo : '') + '.';
  return { tone: verdict[0], verdict: verdict[1], reason: verdict[2], from: from };
}

async function smtpSendTest(event) {
  event.preventDefault();
  const fields = smtpFields(event.currentTarget);
  const result = CLP_ROOT.getElementById('smtp-test-result');
  result.hidden = true;
  busy(true);
  try {
    const reply = await sendJson('/api/test', { domain: fields.domain, recipient: fields.recipient, from: fields.from });
    const outcome = smtpTestOutcome(reply.data);
    result.textContent = '';
    const verdict = document.createElement('strong');
    verdict.className = outcome.tone;
    verdict.textContent = outcome.verdict;
    const reason = document.createElement('span');
    reason.className = 'smtp-test-reason';
    reason.textContent = outcome.reason;
    const from = document.createElement('span');
    from.className = 'hint';
    from.textContent = outcome.from;
    result.append(verdict, reason, from);
    result.className = 'smtp-test-result';
  } catch (error) {
    result.textContent = error.message;
    result.className = 'alert dialog-error';
  } finally {
    result.hidden = false;
    busy(false);
  }
}

window.addEventListener('resize', smtpPlaceLikely);
if (window.visualViewport) ['resize', 'scroll'].forEach(function (type) { window.visualViewport.addEventListener(type, smtpPlaceLikely); });
fleetPhoneQuery().addEventListener('change', smtpPaintPhone);
smtpPaintPhone();
filterFleet();
