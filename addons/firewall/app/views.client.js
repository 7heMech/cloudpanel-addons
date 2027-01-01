// A refusal that names one of CloudPanel's pages links to it.
const FW_PANEL_PAGES = [
  { text: 'Admin → Security → Firewall', href: '/admin/firewall' },
  { text: 'Admin → Settings', href: '/admin/settings' },
];

function fwPageLink(message) {
  return FW_PANEL_PAGES.find(function (page) { return message.indexOf(page.text) !== -1; });
}

function rowState(row) {
  return {
    domain: row.dataset.domain,
    enabled: row.dataset.enabled === 'true',
    selected: Boolean(row.querySelector('.site-checkbox') && row.querySelector('.site-checkbox').checked),
  };
}

async function readState() {
  try {
    const reply = await call('/api/sites');
    return { ok: true, html: reply.html };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function fwPost(path, body) {
  try {
    return await call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body === undefined ? {} : body),
    });
  } finally {
    // A poll changes nothing until it is granted, and would restart a read slower than the polls.
    if (/^\/api\/(hetzner|netcup(?!\/poll)|panel-|protocols)/.test(path)) fwProviderReads = {};
  }
}

function fwEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** `shown`: the page shows the result by itself, so it is only read out. */
function notifyState(state, done, shown) {
  if (state.ok && shown) return announce(done);
  notify(state.ok ? done : done + ' The page may be out of date: ' + state.error, state.ok ? 'ok' : 'warn');
}

async function busyPost(path, body) {
  clearNotice();
  busy(true);
  try {
    return { reply: await fwPost(path, body), error: '' };
  } catch (error) {
    return { reply: null, error: error.message, data: error.data };
  } finally {
    busy(false);
  }
}

// Monotonic sequence so an older readState() reply can never paint over a newer one.
let repaintSeq = 0;

// Reading the new state is part of the change, not something after it: the
// controls stay disabled until it is in hand, so a second click cannot start a
// change whose reply arrives first and paints the older state over the newer
// one. Painting waits for busy() to release, because busy() restores every
// control to what it was disabled as, which would undo what the paint decided.
async function change(path, body, failedAs) {
  clearNotice();
  busy(true);
  let failure = '';
  let state;
  let reply = null;
  try {
    reply = await fwPost(path, body);
  } catch (error) {
    failure = error.message;
  }
  const seq = ++repaintSeq;
  // A change to the sites answers with their card, so nothing else is read again.
  const card = reply && reply.html && CLP_ROOT.getElementById('cf-sites-card');
  try {
    state = card ? { ok: true, html: reply.html } : await readState();
  } finally {
    busy(false);
  }
  if (state.ok && seq === repaintSeq) {
    repaintView(card || CLP_ROOT.getElementById('clp-content'), state.html);
    if (!card) loadPending();
  }
  if (failure) {
    notify(failedAs + failure, 'error', fwPageLink(failure));
    return null;
  }
  state.reply = reply && reply.data;
  return state;
}

async function repaint() {
  const seq = ++repaintSeq;
  const state = await readState();
  if (state.ok && seq === repaintSeq) {
    repaintView(CLP_ROOT.getElementById('clp-content'), state.html);
    loadPending();
  }
  return state;
}

// A gate that is off needs Cloudflare read to say what it lacks, so its card
// follows the page rather than holding the site table back. A repaint within
// a minute reuses that read; switching the gate drops it.
let panelGateRead = null;
// Bumped whenever the gate or its connections change, so a read started before then is dropped.
let panelGateGeneration = 0;

function forgetPanelGate() {
  panelGateRead = null;
  panelGateGeneration++;
}

async function loadPanelGate() {
  const card = CLP_ROOT.getElementById('panel-gate-card');
  if (!card || !card.hasAttribute('data-pending')) return;
  const swap = function (html) {
    const current = CLP_ROOT.getElementById('panel-gate-card');
    if (!current || !current.hasAttribute('data-pending') || !html) return;
    const more = current.querySelector('.pa-more');
    const open = more && more.open;
    current.outerHTML = html;
    const swapped = CLP_ROOT.getElementById('panel-access-more');
    if (open && swapped) swapped.open = true;
  };
  if (panelGateRead && Date.now() - panelGateRead.at < 60000) {
    swap(panelGateRead.html);
    return;
  }
  const generation = panelGateGeneration;
  try {
    const reply = await call('/api/panel-gate');
    if (generation !== panelGateGeneration) return;
    panelGateRead = { at: Date.now(), html: reply.html };
    swap(reply.html);
  } catch (error) {
    if (generation !== panelGateGeneration) return;
    const problem = 'How the panel can be reached could not be read: ' + error.message;
    const lines = card.querySelectorAll('.pa-pending');
    if (!lines.length) return notify(problem, 'error');
    lines.forEach(function (line) { line.textContent = problem; });
    const more = lines[0].closest('details');
    if (more) more.open = true;
  }
}

// What Hetzner and netcup said within the last minute, which a repaint reuses;
// a change that could alter it starts over.
let fwProviderReads = {};

/** Fills in a connected provider's card, which the page draws without waiting for the provider. */
async function loadProvider(provider) {
  const pending = function () {
    const card = CLP_ROOT.getElementById(provider + '-card');
    return card && card.querySelector('[data-pending]');
  };
  if (!pending()) return;
  let read = fwProviderReads[provider];
  if (!read || Date.now() - read.at > 60000) {
    read = fwProviderReads[provider] = { at: Date.now(), reply: call('/api/' + provider) };
  }
  let reply;
  let failure = '';
  try { reply = await read.reply; } catch (error) { failure = error.message; }
  if (fwProviderReads[provider] !== read) return loadProvider(provider);
  if (!pending()) return;
  if (failure) {
    delete fwProviderReads[provider];
    pending().textContent = 'Could not be read: ' + failure;
    CLP_ROOT.getElementById(provider + '-note').hidden = true;
    markSitesTab('bad');
    return;
  }
  const template = document.createElement('template');
  template.innerHTML = reply.html;
  const fresh = Array.from(template.content.children);
  if (!fresh.length) {
    [provider + '-note', provider + '-card'].forEach(function (id) { CLP_ROOT.getElementById(id).remove(); });
  }
  // A dialog already open keeps what was typed into it.
  fresh.forEach(function (node) {
    const current = CLP_ROOT.getElementById(node.id);
    if (current && !current.open) current.replaceWith(node);
  });
  if (reply.attention) markSitesTab(reply.attention);
}

function markSitesTab(tone) {
  const tab = CLP_ROOT.querySelector('[data-section-tab="sites"]');
  const dot = tab.querySelector('.section-dot');
  if (dot && (tone !== 'bad' || dot.classList.contains('tone-bad'))) return;
  if (dot) dot.remove();
  const mark = fwEl('span', 'section-dot tone-' + tone);
  mark.setAttribute('aria-hidden', 'true');
  tab.insertBefore(mark, tab.querySelector('.section-count'));
}

function loadPending() {
  loadPanelGate();
  loadProvider('hetzner');
  loadProvider('netcup');
}

async function setDomains(domains, enabled, shown) {
  if (!domains.length) return false;
  const state = await change('/api/sites', { domains: domains, enabled: enabled }, 'Could not update the Cloudflare setting: ');
  if (!state) return false;
  const one = domains.length === 1;
  const done = (one ? domains[0] : plural(domains.length, 'site')) + (enabled ? ' now allow' : ' no longer allow') + (one ? 's' : '') + ' Cloudflare traffic only.';
  // The change landed; what is on screen is what could not be refreshed, and
  // saying only that it worked would hide rows that are no longer true.
  notifyState(state, done, shown && rowShown(domains[0]));
  return true;
}

async function setSelectedSites(enabled) {
  const rows = siteRows().map(rowState).filter(function (row) { return row.selected; });
  if (!rows.length) return;
  const changing = rows.filter(function (row) { return row.enabled !== enabled; }).length;
  if (changing === 0) {
    notify('The selected sites are already ' + (enabled ? 'on' : 'off') + '; nothing to change.', 'ok');
    return;
  }
  const subject = plural(changing, 'site');
  const accepted = await confirmAction({
    title: enabled ? 'Allow only Cloudflare to reach ' + subject + '?' : 'Let any address reach ' + subject + ' again?',
    text: enabled
      ? 'A site not proxied through Cloudflare, or reached through a Cloudflare Tunnel, stops answering its visitors.'
      : '',
    confirmLabel: enabled ? 'Enable' : 'Disable',
    danger: enabled,
  });
  if (accepted && await setDomains(rows.map(function (row) { return row.domain; }), enabled)) setPicking(false);
}

// A single row is the common correction after a fleet-wide change, so it acts
// at once rather than behind a confirmation.
async function setOne(input) {
  const row = input.closest('tr[data-domain]');
  if (row) await setDomains([row.dataset.domain], input.checked, true);
}

async function toggleFlag(input, path, failedAs, onText, offText, shown) {
  const enabled = input.checked;
  const state = await change(path, { enabled: enabled }, failedAs);
  if (state) notifyState(state, enabled ? onText : offText, shown);
}

function setAutomatic(input) {
  return toggleFlag(input, '/api/policy', 'Could not update the automatic policy: ',
    'New sites will allow Cloudflare only. Existing sites are unchanged.',
    'New sites are left alone. Existing sites are unchanged.');
}

function setVisitorIp(input) {
  return toggleFlag(input, '/api/visitor-ip', 'Could not update Cloudflare visitor IPs: ',
    'Behind Cloudflare, sites now see the visitor\'s IP.',
    'Cloudflare visitor IPs switched off.', true);
}

function fwCloudflareData() {
  const node = CLP_ROOT.getElementById('fw-cf-connection-dialog') || CLP_ROOT.getElementById('fw-cf-card');
  if (!node) return { connections: [], serverIps: [] };
  try { return JSON.parse(node.dataset.fwCf || '{}'); } catch (e) { return { connections: [], serverIps: [] }; }
}

function fwEditCloudflare(id) {
  const data = fwCloudflareData();
  const connection = id ? (data.connections || []).find(function (c) { return c.id === id; }) : null;
  const filled = cfFillConnectionDialog('fw-cf', { id: id, connection: connection, serverIps: data.serverIps });
  if (filled) openDialog('fw-cf-connection-dialog');
}

/** What `cfAfterTokenEdit` runs: the zones, and what Panel access needs of the token. */
function fwTokenCheck() {
  return {
    root: 'clp-content',
    read: async function () {
      let failure = null;
      try { await fwPost('/api/edge/check', {}); } catch (error) { failure = error; }
      const state = await readState();
      if (!state.ok) throw new Error(state.error);
      return { html: state.html, failure: failure };
    },
    paint: function (reply) {
      forgetPanelGate();
      repaintView(CLP_ROOT.getElementById('clp-content'), reply.html);
      loadPending();
    },
  };
}

async function fwSaveCloudflare(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const dialog = CLP_ROOT.getElementById('fw-cf-connection-dialog');
  clearDialogError();
  const sent = await busyPost('/addons/api/cloudflare', {
    id: form.elements.namedItem('id').value || null,
    label: form.elements.namedItem('label').value,
    token: form.elements.namedItem('token').value,
  });
  if (sent.error) {
    if (dialog && dialog.open) return showDialogError(dialog, sent.error);
    notify('Could not save Cloudflare connection: ' + sent.error, 'error');
    return;
  }
  if (dialog && dialog.open) dialog.close();
  forgetPanelGate();
  replyNotice(Object.assign(await repaint(), { reply: sent.reply.data }));
}

async function fwRemoveCloudflare(id) {
  const connection = (fwCloudflareData().connections || []).find(function (c) { return c.id === id; });
  const accepted = await confirmAction({
    title: 'Remove ' + (connection ? connection.label : 'Cloudflare connection') + '?',
    text: 'DNS, Redirects and Firewall stop using it. Its token stays valid until you delete it in Cloudflare.',
    confirmLabel: 'Remove', danger: true,
  });
  if (!accepted) return;
  const sent = await busyPost('/addons/api/cloudflare/remove', { id: id });
  if (sent.error) return notify('Could not remove Cloudflare connection: ' + sent.error, 'error');
  forgetPanelGate();
  replyNotice(Object.assign(await repaint(), { reply: sent.reply.data }));
}

function setProtocols(input) {
  return toggleFlag(input, '/api/protocols', 'Could not switch the protocols: ',
    'Rules on CloudPanel\'s Firewall page can open UDP again.',
    'Every rule on CloudPanel\'s Firewall page is TCP only again. The choices are kept.');
}

function replyNotice(state) {
  notifyState(state, (state.reply && state.reply.notice) || 'Done.');
}

let hetznerConnecting = false;

// A whole token pasted anywhere in the dialog replaces what the field holds and connects.
function pasteHetznerToken(event) {
  const token = event.clipboardData.getData('text/plain').trim();
  if (!/^[A-Za-z0-9]{32,128}$/.test(token)) return;
  event.preventDefault();
  if (hetznerConnecting) return;
  CLP_ROOT.getElementById('hetzner-token').value = token;
  return connectHetzner(event);
}

// The dialog stays open, with the token, until Hetzner accepts it; closing it clears both.
async function connectHetzner(event) {
  event.preventDefault();
  if (hetznerConnecting) return;
  const input = CLP_ROOT.getElementById('hetzner-token');
  const problem = CLP_ROOT.getElementById('hz-connect-error');
  const status = CLP_ROOT.getElementById('hz-connect-status');
  const token = input.value.trim();
  if (!token) return;
  problem.hidden = true;
  const waiting = status.textContent;
  status.textContent = 'Checking the token with Hetzner…';
  hetznerConnecting = true;
  const sent = await busyPost('/api/hetzner/token', { token: token });
  hetznerConnecting = false;
  status.textContent = waiting;
  const dialog = CLP_ROOT.getElementById('hz-connect-dialog');
  if (sent.error) {
    // Escape or the backdrop may have closed it meanwhile.
    if (!dialog.open) return notify('Could not connect Hetzner: ' + sent.error, 'error');
    problem.textContent = sent.error;
    problem.hidden = false;
    input.focus();
    return;
  }
  dialog.close();
  replyNotice(Object.assign(await repaint(), { reply: sent.reply.data }));
}

function resetHetznerConnect(dialog) {
  dialog.querySelector('#hetzner-token').value = '';
  dialog.querySelector('#hz-connect-error').hidden = true;
}

async function removeHetznerToken() {
  const accepted = await confirmAction({
    title: 'Remove the Hetzner token?',
    text: 'It stays valid until you delete it in Hetzner.',
    confirmLabel: 'Remove', danger: true,
  });
  if (!accepted) return;
  const state = await change('/api/hetzner/token/remove', {}, 'Could not remove the token: ');
  if (state) replyNotice(state);
}

// netcup's device sign-in: root asks netcup for a code, the operator grants
// access at netcup with it, and the page asks root, as often as netcup
// allows, whether that happened. Closing the dialog stops asking; the code
// then expires at netcup.
let netcupSignIn = null;
// The run started last, which stopping leaves in place: a granted run repaints only while it is still this.
let netcupLatest = null;

function stopNetcupConnect(run) {
  const stopping = run || netcupSignIn;
  if (stopping) stopping.stopped = true;
  if (netcupSignIn === stopping) netcupSignIn = null;
}

async function startNetcupConnect() {
  stopNetcupConnect();
  const run = { stopped: false };
  netcupSignIn = run;
  netcupLatest = run;
  const sent = await busyPost('/api/netcup/connect', {});
  if (sent.error) {
    stopNetcupConnect(run);
    notify('Could not start netcup\'s sign-in: ' + sent.error, 'error');
    return;
  }
  if (run.stopped) return;
  const byId = function (id) { return CLP_ROOT.getElementById(id); };
  const dialog = byId('nc-connect-dialog');
  const status = byId('nc-connect-status');
  const problem = byId('nc-connect-error');
  const sign = sent.reply.data;
  byId('nc-connect-code').textContent = sign.userCode;
  byId('nc-connect-link').href = sign.verificationUri;
  status.textContent = 'Waiting for netcup…';
  status.hidden = false;
  problem.hidden = true;
  dialog.showModal();
  const fail = function (message) {
    status.hidden = true;
    problem.textContent = message;
    problem.hidden = false;
  };
  let interval = sign.interval;
  const deadline = Date.now() + sign.expiresIn * 1000;
  while (Date.now() < deadline) {
    await new Promise(function (resolve) { setTimeout(resolve, interval * 1000); });
    if (run.stopped) return;
    let polled = null;
    try {
      polled = await fwPost('/api/netcup/poll', {});
    } catch (error) {
      if (!run.stopped) fail(error.message);
      stopNetcupConnect(run);
      return;
    }
    const data = polled.data || {};
    if (data.pending) {
      if (run.stopped) return;
      interval = data.interval || interval;
      continue;
    }
    // Granted: refresh unless a newer sign-in now owns the shared dialog.
    const owns = netcupSignIn === run;
    if (!owns && netcupSignIn) return;
    stopNetcupConnect(run);
    if (owns && dialog.open) dialog.close();
    fwProviderReads = {};
    const seq = ++repaintSeq;
    const state = await readState();
    if (netcupSignIn || netcupLatest !== run) return;
    if (state.ok && seq === repaintSeq) {
      repaintView(CLP_ROOT.getElementById('clp-content'), state.html);
      loadPending();
    }
    replyNotice(Object.assign(state, { reply: data }));
    return;
  }
  if (!run.stopped) fail('The code expired before access was granted; connect again.');
  stopNetcupConnect(run);
}

async function removeNetcupSignIn() {
  const accepted = await confirmAction({
    title: 'Disconnect netcup?',
    text: 'Firewall also asks netcup to revoke the sign-in.',
    confirmLabel: 'Disconnect', danger: true,
  });
  if (!accepted) return;
  const state = await change('/api/netcup/remove', {}, 'Could not disconnect netcup: ');
  if (state) replyNotice(state);
}

// The review in sections: a short lead, labelled lists, what leaves it
// without effect or closes, and the way back. A cloud firewall's list names
// hostnames; Panel access sends its own lists of short sentences.
function showReview(review) {
  const byId = function (id) { return CLP_ROOT.getElementById(id); };
  const dialog = byId('hz-review');
  byId('hz-review-title').textContent = review.title;
  byId('hz-review-text').textContent = review.text;
  const lists = byId('hz-review-lists');
  lists.textContent = '';
  const hostnames = review.lists ? [] : [{ label: review.listLabel, items: review.details }];
  hostnames.concat(review.lists || []).forEach(function (section) {
    if (!section.items.length) return;
    const list = fwEl('ul', 'hz-review-list');
    section.items.forEach(function (line) {
      if (review.lists) {
        list.appendChild(fwEl('li', '', line));
        return;
      }
      const at = line.indexOf(' resolves to ');
      const item = fwEl('li');
      item.appendChild(fwEl('strong', '', at < 0 ? line : line.slice(0, at)));
      if (at >= 0) item.appendChild(fwEl('span', 'hint', line.slice(at + 1)));
      list.appendChild(item);
    });
    lists.appendChild(fwEl('h3', 'hz-review-label', section.label));
    lists.appendChild(list);
  });
  if (review.unresolved && review.unresolved.length) {
    const more = fwEl('details', 'hz-review-unresolved');
    more.appendChild(fwEl('summary', '', review.unresolved.length === 1
      ? '1 hostname has no DNS record, so nothing changes for it'
      : review.unresolved.length + ' hostnames have no DNS record, so nothing changes for them'));
    const names = fwEl('ul', 'hz-review-list');
    review.unresolved.forEach(function (name) { names.appendChild(fwEl('li', '', name)); });
    more.appendChild(names);
    lists.appendChild(more);
  }
  const warn = byId('hz-review-warn');
  warn.textContent = '';
  const closing = Boolean(review.closes && review.closes.length);
  // What introduces the closing ports comes last, as their heading.
  review.warnings.forEach(function (line, index) { warn.appendChild(fwEl(closing && index === review.warnings.length - 1 ? 'strong' : 'p', '', line)); });
  if (closing) {
    const closes = fwEl('ul');
    review.closes.forEach(function (line) { closes.appendChild(fwEl('li', '', line)); });
    warn.appendChild(closes);
  }
  warn.hidden = warn.childElementCount === 0;
  const back = byId('hz-review-way-back');
  back.textContent = review.wayBack;
  back.hidden = !review.wayBack;
  const typed = byId('hz-review-typed');
  typed.value = '';
  byId('hz-review-typed-field').hidden = !review.typed;
  byId('hz-review-typed-word').textContent = review.typed || '';
  const accept = byId('hz-review-accept');
  accept.textContent = review.confirmLabel;
  accept.className = review.danger ? 'btn btn-danger' : 'btn btn-primary';
  const sync = function () { accept.disabled = Boolean(review.typed) && typed.value.trim() !== review.typed; };
  typed.oninput = sync;
  sync();
  dialog.returnValue = '';
  dialog.showModal();
  // Always in view, so a long review stays at its start.
  if (review.typed) typed.focus({ preventScroll: true });
  return new Promise(function (resolve) {
    dialog.addEventListener('close', function () { resolve(dialog.returnValue === 'accept'); }, { once: true });
  });
}

// Root answers the first request with what the change would do, or refuses
// it; only the review it sent, confirmed, makes the change. `accept` shows
// the review and answers what to send with the confirmation, or null. The
// control stays as it was until the page repaints with what changed.
async function reviewedSwitch(path, body, accept) {
  const sent = await busyPost(path, body);
  if (sent.error) return notify(sent.error, 'error', fwPageLink(sent.error));
  const review = sent.reply.data && sent.reply.data.review;
  if (!review) {
    replyNotice(Object.assign(await repaint(), { reply: sent.reply.data }));
    return;
  }
  const extra = await accept(review);
  if (!extra) return;
  const state = await change(path, Object.assign({ confirm: review.digest }, body, extra), 'Could not switch: ');
  if (!state) return;
  if (state.reply && state.reply.review) {
    notify('What this change would do has changed since you confirmed it; switch it again to see the new review.', 'warn');
    return;
  }
  replyNotice(state);
}

// One reviewed change at a time, at a provider or for Panel access, since they
// share one dialog and a second must not replace the first's review.
let reviewBusy = false;

async function oneReview(run) {
  if (reviewBusy) return notify('Another change is still being reviewed.', 'warn');
  reviewBusy = true;
  try {
    await run();
  } finally {
    reviewBusy = false;
  }
}

function setCloud(input, provider) {
  const enabled = input.checked;
  input.checked = !enabled;
  return oneReview(function () {
    return reviewedSwitch('/api/' + provider + '/switch', { enabled: enabled }, async function (review) {
      if (!await showReview(review)) return null;
      return { typed: CLP_ROOT.getElementById('hz-review-typed').value.trim() };
    });
  });
}

async function setCloudSsh(input, provider) {
  const enabled = input.checked;
  input.checked = !enabled;
  const port = 'port ' + input.dataset.ports;
  const accepted = await confirmAction(enabled ? {
    title: 'Open SSH?',
    text: 'The addresses CloudPanel\'s Firewall page allows can connect to ' + port + ' again.',
    confirmLabel: 'Open SSH',
  } : input.dataset.spare ? {
    title: 'Turn off the addon\'s SSH rule?',
    text: 'A ' + input.dataset.spare + ' of yours still opens ' + port + ', so SSH stays open as that allows it.',
    confirmLabel: 'Turn off',
  } : {
    title: 'Close SSH?',
    text: 'Nobody can connect to ' + port + ' any more, so site users lose SFTP. You can open it here again.',
    confirmLabel: 'Close SSH', danger: true,
  });
  if (!accepted) return;
  const state = await change('/api/' + provider + '/ssh', { enabled: enabled }, 'Could not change SSH: ');
  if (state) replyNotice(state);
}

/** A change to Panel access; one that was refused or called off dropped the card's read, so it starts again. */
function changePanelGate(path, body) {
  return oneReview(async function () {
    forgetPanelGate();
    const seq = repaintSeq;
    await reviewedSwitch(path, body, async function (review) {
      return await showReview(review) ? {} : null;
    });
    if (seq === repaintSeq) loadPanelGate();
  });
}

// Root reads how this request came in, which Only through its domain locks to.
function choosePanelAccess(level) {
  return changePanelGate('/api/panel-gate', { level: level });
}

function setPanelAccess(input) {
  const current = CLP_ROOT.querySelector('input[name="panel-access"][data-current]');
  if (current) current.checked = true;
  else input.checked = false;
  return choosePanelAccess(input.value);
}

// Only through its domain again, the way this page came in now.
function applyPanelDetection() {
  return choosePanelAccess('domain');
}

function setPanelTunnel(enabled) {
  return changePanelGate('/api/panel-tunnel', { enabled: enabled });
}

// --- Cloudflare edge defaults ----------------------------------------------

let fwEdgeReviewToken = '';

function fwReadEdgeForm() {
  const form = CLP_ROOT.getElementById('fw-edge-form');
  if (!form) return null;
  const val = function (name) {
    const el = form.elements.namedItem(name);
    return el ? el.value : '';
  };
  const checked = function (name) {
    const el = form.elements.namedItem(name);
    return Boolean(el && el.checked);
  };
  return {
    ssl: val('ssl') || null,
    alwaysHttps: val('alwaysHttps') === '' ? null : val('alwaysHttps') === 'on',
    acmeFullSsl: checked('acmeFullSsl'),
    webmailFullSsl: checked('webmailFullSsl'),
    skipFirewallIps: val('skipFirewallIps').split(/[\s,]+/).filter(Boolean),
  };
}

function fwShowEdgeReview(review) {
  const byId = function (id) { return CLP_ROOT.getElementById(id); };
  const dialog = byId('fw-edge-review-dialog');
  if (!dialog) return;
  fwEdgeReviewToken = review.token || '';
  byId('fw-edge-review-title').textContent = review.title || 'Review Cloudflare edge changes';
  byId('fw-edge-review-text').textContent = review.text || '';

  const warnBox = byId('fw-edge-review-warnings');
  warnBox.textContent = '';
  (review.warnings || []).forEach(function (line) { warnBox.appendChild(fwEl('p', '', line)); });
  warnBox.hidden = !(review.warnings && review.warnings.length);

  const zonesEl = byId('fw-edge-review-zones');
  zonesEl.textContent = '';
  (review.zones || []).forEach(function (zone) {
    const block = fwEl('div', 'fw-edge-review-zone');
    const head = fwEl('div', 'fw-edge-review-zone-head');
    head.appendChild(fwEl('strong', '', zone.zoneName));
    if (zone.connectionLabel || zone.accountName) {
      head.appendChild(fwEl('span', 'hint', [zone.connectionLabel, zone.accountName].filter(Boolean).join(' · ')));
    }
    block.appendChild(head);
    if (zone.error) block.appendChild(fwEl('p', 'hint tone-bad', zone.error));
    (zone.conflicts || []).forEach(function (conflict) { block.appendChild(fwEl('p', 'hint tone-bad', conflict)); });
    if (zone.changes && zone.changes.length) {
      const list = fwEl('ul', 'fw-edge-review-list');
      zone.changes.forEach(function (item) {
        const li = fwEl('li');
        const row = fwEl('div', 'fw-edge-review-item');
        const tone = item.destructive || item.conflict ? 'tone-bad' : item.action === 'create' ? 'tone-ok' : 'tone-warn';
        const label = item.destructive ? 'Destructive' : item.conflict ? 'Conflict' : item.action === 'create' ? 'Add' : item.action === 'delete' ? 'Remove' : 'Change';
        row.appendChild(fwEl('span', 'badge ' + tone, label));
        const text = fwEl('span', 'fw-edge-review-detail');
        text.append(fwEl('strong', '', item.subject + ': '), document.createTextNode(item.before ? item.before + ' → ' + item.detail : item.detail));
        row.appendChild(text);
        li.appendChild(row);
        if (item.reason) li.appendChild(fwEl('div', 'hint tone-warn fw-edge-review-reason', item.reason));
        list.appendChild(li);
      });
      block.appendChild(list);
    }
    zonesEl.appendChild(block);
  });

  const confirmBtn = byId('fw-edge-review-confirm');
  confirmBtn.textContent = review.confirmLabel || 'Confirm';
  confirmBtn.className = review.danger ? 'btn btn-danger' : 'btn btn-primary';
  confirmBtn.disabled = Boolean(review.blocked);
  if (!dialog.open) dialog.showModal();
}

async function fwEdgePost(path, body, failedAs) {
  const sent = await busyPost(path, body);
  if (sent.error) return notify(failedAs + sent.error, 'error');
  const data = sent.reply && sent.reply.data;
  if (data && data.review) return fwShowEdgeReview(data.review);
  const dialog = CLP_ROOT.getElementById('fw-edge-review-dialog');
  if (dialog && dialog.open) dialog.close();
  replyNotice(Object.assign(await repaint(), { reply: data }));
}

function fwCheckEdge() {
  return fwEdgePost('/api/edge/check', {}, 'Could not check Cloudflare edge defaults: ');
}

function fwSaveEdgeForm(event) {
  event.preventDefault();
  return fwSaveEdge(true);
}

function fwSaveEdge(approve) {
  const defaults = fwReadEdgeForm();
  if (!defaults) return;
  return fwEdgePost('/api/edge/defaults', { defaults: defaults, approve: Boolean(approve) }, 'Could not save Cloudflare edge defaults: ');
}

async function fwPauseEdge() {
  const accepted = await confirmAction({
    title: 'Pause automatic Cloudflare edge defaults?',
    text: 'Existing zones stay as they are. The zones of new sites get none until you approve them again.',
    confirmLabel: 'Pause',
    danger: false,
  });
  if (!accepted) return;
  return fwEdgePost('/api/edge/defaults', { pause: true }, 'Could not pause Cloudflare edge defaults: ');
}

function fwReviewEdgeZones(zoneKeys) {
  return fwEdgePost('/api/edge/review-zones', { zoneKeys: zoneKeys }, 'Could not review zone edge changes: ');
}

function fwEdgeBoxes() {
  return Array.from(CLP_ROOT.querySelectorAll('.fw-edge-zone-table .site-checkbox'));
}

function fwReviewPickedZones() {
  return fwReviewEdgeZones(fwEdgeBoxes().filter(function (box) { return box.checked; })
    .map(function (box) { return box.closest('tr').dataset.zoneKey; }));
}

function fwPickEdgeZones(checked) {
  fwEdgeBoxes().forEach(function (box) { box.checked = checked; });
  fwPaintEdgePicks();
}

function fwToggleEdgeZone(button) {
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
}

function fwPaintEdgePicks() {
  const boxes = fwEdgeBoxes();
  const picked = boxes.filter(function (box) { return box.checked; }).length;
  const every = picked === boxes.length;
  boxes.forEach(function (box) { box.closest('tr').setAttribute('aria-selected', String(box.checked)); });
  const note = CLP_ROOT.getElementById('fw-edge-picked');
  note.textContent = picked ? picked + ' of ' + boxes.length + ' selected' : 'No zones selected';
  note.dataset.short = picked ? picked + ' selected' : '';
  setDisabled(CLP_ROOT.getElementById('fw-edge-review-picked'), picked === 0);
  const all = CLP_ROOT.getElementById('fw-edge-pick-all');
  all.checked = every;
  all.indeterminate = picked > 0 && !every;
  const allBtn = CLP_ROOT.getElementById('fw-edge-pick-all-btn');
  allBtn.dataset.every = every ? '1' : '';
  allBtn.textContent = every ? 'Deselect all' : 'Select all';
}

function fwChooseEdgeZone(zone, select) {
  const value = select.value;
  select.value = '';
  if (!value) return;
  const parts = value.split('/');
  if (parts.length !== 2) return;
  return fwEdgePost('/api/edge/zone-choice', { zone: zone, connectionId: parts[0], zoneId: parts[1] }, 'Could not select Cloudflare zone: ');
}

async function fwConfirmEdge() {
  if (!fwEdgeReviewToken) return;
  const dialog = CLP_ROOT.getElementById('fw-edge-review-dialog');
  const sent = await busyPost('/api/edge/confirm', { token: fwEdgeReviewToken });
  if (sent.error) {
    // A review refused while Cloudflare asks to wait stays open, to confirm after that.
    if (sent.data && sent.data.reviewEnded) {
      if (dialog && dialog.open) dialog.close();
      fwEdgeReviewToken = '';
      await repaint();
    }
    return notify('Could not apply Cloudflare edge changes: ' + sent.error, 'error');
  }
  const data = sent.reply && sent.reply.data;
  if (data && data.review) {
    fwShowEdgeReview(data.review);
    return notify('Cloudflare changed since this review was prepared; review the updated plan before confirming.', 'warn');
  }
  if (dialog && dialog.open) dialog.close();
  fwEdgeReviewToken = '';
  replyNotice(Object.assign(await repaint(), { reply: data }));
}

function firewallReady() {
  paintFleetSelection();
  loadPending();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', firewallReady);
else firewallReady();
