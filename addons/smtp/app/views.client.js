let smtpState = JSON.parse(CLP_ROOT.getElementById('smtp-state')?.textContent || '{}');

function smtpFields(form) {
  return Object.fromEntries(new FormData(form).entries());
}

// One request at a time, or a late reply would draw an older state over a newer one: a select stays usable while one runs.
let smtpQueue = Promise.resolve();

/** `shown`: the page shows the result by itself, so it is only read out. A function is asked once the page is repainted. */
async function smtpPost(path, body, done, shown) {
  busy(true);
  try {
    const request = smtpQueue.then(function () { return sendJson(path, body); });
    smtpQueue = request.catch(function () {});
    const reply = await request;
    repaintView(CLP_ROOT.getElementById('smtp-root'), reply.html);
    smtpState = reply.data;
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
  if (await smtpPost('/api/assign', { domains: moving.map(function (row) { return row.dataset.domain; }), profileId: id },
    'Mail from ' + plural(moving.length, 'site') + ' ' + smtpWhere(id) + '.')) setPicking(false);
}

function smtpList(value) {
  return String(value || '').split(/[\s,]+/).map(function (part) { return part.replace(/\.$/, ''); }).filter(Boolean);
}

function smtpSite(domain) {
  return smtpState.sites.find(function (item) { return item.domain === domain; });
}

// --- what a site's row opens: its From name and the domains it also sends as --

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
  const domain = CLP_ROOT.getElementById('smtp-site-form').elements.namedItem('domain').value;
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

/** A phone would open its keyboard over the window for a field. */
function smtpFocusWindow(id = 'smtp-grants-domains') {
  CLP_ROOT.getElementById(window.matchMedia('(hover: hover)').matches ? id : 'smtp-site-dialog').focus();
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

function smtpEditSite(domain) {
  const site = smtpSite(domain);
  const form = CLP_ROOT.getElementById('smtp-site-form');
  const input = CLP_ROOT.getElementById('smtp-grants-domains');
  const relayed = !site.blocked && !site.bypass && smtpState.profiles.some(function (profile) { return profile.id === site.profileId && profile.relay; });
  // The row has the address in words, and only where its app's mail goes through what sets the name.
  const sender = CLP_ROOT.querySelector('tr[data-domain="' + CSS.escape(domain) + '"] .smtp-sender');
  const named = Boolean(sender) && (site.phpVersion !== null || site.type === 'reverse-proxy');
  form.reset();
  form.elements.namedItem('domain').value = domain;
  form.elements.namedItem('fromName').value = site.fromName;
  CLP_ROOT.getElementById('smtp-site-heading').textContent = domain;
  CLP_ROOT.getElementById('smtp-from-field').hidden = !named;
  CLP_ROOT.getElementById('smtp-from-sender').innerHTML = named ? sender.innerHTML : '';
  const problem = CLP_ROOT.getElementById('smtp-site-problem');
  problem.hidden = !site.blocked && !site.bypass;
  problem.innerHTML = problem.hidden ? '' : '<strong>' + (site.blocked ? 'Blocked' : 'Bypassed') + '</strong><p>' + escHtml(site.blocked || 'Its PHP-FPM pool sets its own sendmail_path') + '.</p>';
  CLP_ROOT.getElementById('smtp-site-test').hidden = !relayed;
  input.setCustomValidity('');
  smtpDomains = site.grants.slice();
  smtpPaintDomains();
  CLP_ROOT.getElementById('smtp-site-dialog').showModal();
  smtpFocusWindow(named ? 'smtp-from-name' : 'smtp-grants-domains');
}

function smtpSaveSite(form) {
  if (!smtpAddTyped()) return false;
  const fields = smtpFields(form);
  const body = { domain: fields.domain, domains: smtpDomains };
  if (!CLP_ROOT.getElementById('smtp-from-field').hidden) body.fromName = fields.fromName.trim();
  return smtpPost('/api/grants', body, 'Saved ' + fields.domain + '.');
}

/** Saves what was typed first, so the test goes out with it. */
async function smtpTestSite(form) {
  const fields = smtpFields(form);
  const site = smtpSite(fields.domain);
  const changed = fields.fromName.trim() !== site.fromName || smtpDomains.join() !== site.grants.join() || CLP_ROOT.getElementById('smtp-grants-domains').value.trim();
  if (!changed || await smtpSaveSite(form)) smtpOpenTest(fields.domain);
}

// --- test -------------------------------------------------------------------

function smtpOpenTest(domain) {
  CLP_ROOT.getElementById('smtp-site-dialog')?.close();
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
