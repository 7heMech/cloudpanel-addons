let smtpState = JSON.parse(CLP_ROOT.getElementById('smtp-state')?.textContent || '{}');

function smtpFields(form) {
  return Object.fromEntries(new FormData(form).entries());
}

async function smtpPost(path, body, done) {
  busy(true);
  try {
    // Its reply redraws the page, so names on their way are saved first.
    await smtpNames;
    const reply = await sendJson(path, body);
    repaintView(CLP_ROOT.getElementById('smtp-root'), reply.html);
    smtpState = reply.data;
    notify(done, 'ok');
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
  if (accepted) smtpPost('/api/profiles/delete', { id: id }, 'Deleted ' + smtpProfileName(id) + '.');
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
    'Mail from ' + row.dataset.domain + ' ' + smtpWhere(id) + '.');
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
  return String(value || '').split(/[\s,]+/).map(function (part) { return part.trim(); }).filter(Boolean);
}

function smtpSite(domain) {
  return smtpState.sites.find(function (item) { return item.domain === domain; });
}

// --- the From name, in the row ----------------------------------------------

let smtpNames = Promise.resolve();

/** Saves one after the other without redrawing, so the next one can be typed meanwhile. */
function smtpSaveName(input) {
  const domain = input.dataset.domain;
  const name = input.value.trim();
  if (name === input.dataset.saved) return input.removeAttribute('aria-invalid');
  input.dataset.saved = name;
  smtpNames = smtpNames.then(async function () {
    // The page may have been redrawn since.
    const field = function () { return CLP_ROOT.getElementById(input.id) || input; };
    try {
      smtpState = (await sendJson('/api/grants', { domain: domain, fromName: name })).data;
      const now = field();
      const site = smtpSite(domain);
      if (now.value.trim() === name) delete now.dataset.keep;
      now.removeAttribute('aria-invalid');
      now.closest('tr').dataset.sortFrom = (site.fromName + ' ' + site.sender).trim();
      now.nextElementSibling.classList.add('is-saved');
      setTimeout(function () { now.nextElementSibling.classList.remove('is-saved'); }, 2000);
      announce('Saved the From name for ' + domain);
    } catch (error) {
      const now = field();
      if (now.dataset.saved === name) now.dataset.saved = (smtpSite(domain) || {}).fromName || '';
      now.setAttribute('aria-invalid', 'true');
      notify(domain + ': ' + error.message, 'error');
    }
  });
}

/** Enter saves and goes to the next site's name, Shift+Enter to the one before; Escape puts back the saved one. */
function smtpNameKey(event) {
  const input = event.currentTarget;
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    input.value = (smtpSite(input.dataset.domain) || {}).fromName || '';
    input.removeAttribute('aria-invalid');
  }
  if (event.key !== 'Enter') return;
  event.preventDefault();
  smtpSaveName(input);
  const shown = Array.from(CLP_ROOT.querySelectorAll('.smtp-name')).filter(function (item) { return item.offsetParent; });
  const next = shown[shown.indexOf(input) + (event.shiftKey ? -1 : 1)];
  if (next) { next.focus(); next.select(); }
}

// --- the domains a site also sends as ---------------------------------------

const SMTP_HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** Of more added domains than this, the rest are behind a button. */
const SMTP_ENTRIES = 6;
let smtpDomains = [];
let smtpEveryDomain = false;
let smtpEveryLikely = false;

/** Domains to suggest: DNS zones and other sites, without what another profile sends. The domains this one is under come first. */
function smtpSuggestions(domain) {
  const own = smtpSite(domain) || {};
  const bare = function (name) { return name.replace(/^www\./, ''); };
  const taken = new Set([domain, bare(domain)].concat(smtpDomains));
  const names = new Set(smtpState.zones);
  smtpState.sites.forEach(function (site) {
    if (site.profileId && site.profileId !== own.profileId) [site.domain, bare(site.domain)].concat(site.grants).forEach(function (name) { taken.add(name); });
    else names.add(bare(site.domain));
  });
  const above = function (name) { return domain.endsWith('.' + name) ? 0 : 1; };
  return Array.from(names).filter(function (name) { return !taken.has(name); })
    .sort(function (a, b) { return above(a) - above(b) || (a < b ? -1 : 1); });
}

/** What is typed, once it is a whole domain, then its matches. `likely` counts those shown before More: with nothing typed, the domains this site is under and what else is under those. */
function smtpLikely(domain, typed) {
  const names = smtpSuggestions(domain);
  if (typed) {
    const found = names.filter(function (name) { return name !== typed && name.includes(typed); })
      .sort(function (a, b) { return b.startsWith(typed) - a.startsWith(typed); });
    if (SMTP_HOSTNAME.test(typed) && !smtpDomains.includes(typed)) found.unshift(typed);
    return { names: found, likely: found.length };
  }
  const above = names.concat(smtpDomains).filter(function (name) { return domain.endsWith('.' + name); });
  const near = names.filter(function (name) { return above.some(function (parent) { return name === parent || name.endsWith('.' + parent); }); });
  return { names: near.concat(names.filter(function (name) { return !near.includes(name); })), likely: near.length };
}

function smtpPaintLikely() {
  const row = CLP_ROOT.getElementById('smtp-likely');
  const typed = CLP_ROOT.getElementById('smtp-grants-domains').value.trim().toLowerCase();
  // Several pasted at once are added as they are.
  const several = /[\s,]/.test(typed);
  const found = several ? { names: [], likely: 0 } : smtpLikely(CLP_ROOT.getElementById('smtp-grants-form').elements.namedItem('domain').value, typed);
  row.innerHTML = found.names.map(function (name, index) {
    return '<button class="btn" type="button"' + (typed && !index ? ' data-enter' : '') + ' data-domain="' + escHtml(name) + '" aria-label="Add ' + escHtml(name) + '" onclick="smtpAddDomains([this.dataset.domain])">+ ' + escHtml(name) + '</button>';
  }).join('') + (found.names.length ? '<button class="smtp-more" type="button" onclick="smtpEveryLikely = true; smtpPaintLikely(); CLP_ROOT.querySelector(\'#smtp-likely .btn\').focus()"></button>'
    : typed && !several ? '<span class="hint">' + (smtpDomains.includes(typed) ? 'Already added' : 'Type the whole domain') + '</span>' : '');
  if (!found.names.length) return;
  // One line of them, with the rest behind More.
  const buttons = Array.from(row.querySelectorAll('.btn'));
  const more = row.lastElementChild;
  let shown = smtpEveryLikely ? buttons.length : found.likely;
  const paint = function () {
    buttons.forEach(function (button, index) { button.hidden = index >= shown; });
    more.hidden = shown === buttons.length;
    more.textContent = shown ? '+' + (buttons.length - shown) + ' more' : 'Choose from ' + plural(buttons.length, 'domain');
  };
  paint();
  while (!smtpEveryLikely && shown > 1 && (more.hidden ? buttons[shown - 1] : more).offsetTop > buttons[0].offsetTop + buttons[0].offsetHeight) { shown--; paint(); }
}

function smtpPaintDomains() {
  const shown = smtpEveryDomain || smtpDomains.length <= SMTP_ENTRIES ? smtpDomains : smtpDomains.slice(0, SMTP_ENTRIES - 1);
  CLP_ROOT.getElementById('smtp-domains').innerHTML = shown.map(function (name) {
    return '<li><span>' + escHtml(name) + '</span><button type="button" data-domain="' + escHtml(name) + '" aria-label="Remove ' + escHtml(name) + '" onclick="smtpRemoveDomain(this.dataset.domain)">&times;</button></li>';
  }).join('') + (shown.length < smtpDomains.length ? '<li><button class="smtp-more" type="button" onclick="smtpEveryDomain = true; smtpPaintDomains(); smtpRefocus()">+' + (smtpDomains.length - shown.length) + ' more</button></li>' : '');
  smtpPaintLikely();
}

/** Back to typing, but on a phone that would open its keyboard, so it stays on a button there. */
function smtpRefocus() {
  const button = CLP_ROOT.querySelector('#smtp-domains button, #smtp-likely .btn');
  if (button && !window.matchMedia('(hover: hover)').matches) button.focus();
  else CLP_ROOT.getElementById('smtp-grants-domains').focus();
}

/** The newest goes first, where it is seen however many there are. */
function smtpAddDomains(names) {
  smtpDomains = Array.from(new Set(names.concat(smtpDomains)));
  CLP_ROOT.getElementById('smtp-grants-domains').value = '';
  smtpEveryLikely = false;
  smtpPaintDomains();
  announce('Added ' + names.join(', '));
  smtpRefocus();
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

function smtpRemoveDomain(name) {
  smtpDomains = smtpDomains.filter(function (domain) { return domain !== name; });
  smtpPaintDomains();
  announce('Removed ' + name);
  smtpRefocus();
}

function smtpDomainTyped(event) {
  event.currentTarget.setCustomValidity('');
  smtpEveryLikely = false;
  smtpPaintLikely();
}

/** Enter adds the marked suggestion, and saves once nothing is typed. */
function smtpDomainKey(event) {
  if (event.key !== 'Enter' || event.isComposing || !event.currentTarget.value.trim()) return;
  event.preventDefault();
  const first = CLP_ROOT.querySelector('#smtp-likely [data-enter]');
  if (first) smtpAddDomains([first.dataset.domain]);
  else smtpAddTyped();
}

function smtpEditGrants(domain) {
  const input = CLP_ROOT.getElementById('smtp-grants-domains');
  CLP_ROOT.getElementById('smtp-grants-form').elements.namedItem('domain').value = domain;
  input.value = '';
  input.setCustomValidity('');
  smtpDomains = ((smtpSite(domain) || {}).grants || []).slice();
  smtpEveryDomain = smtpEveryLikely = false;
  CLP_ROOT.getElementById('smtp-grants-heading').textContent = 'Domains for ' + domain;
  CLP_ROOT.getElementById('smtp-grants-dialog').showModal();
  // Once it is open: how many suggestions fit is measured.
  smtpPaintDomains();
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
    result.className = 'smtp-test-result tone-bad';
  } finally {
    result.hidden = false;
    busy(false);
  }
}

paintFleetSelection();
