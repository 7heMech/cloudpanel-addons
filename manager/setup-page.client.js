let clpSetupOpen = {};
let clpSetupLastFocusCheck = 0;
let clpSetupRefreshTicket = 0;
let clpSetupGuideBusy = false;

function setupCalm() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function setupReadState() {
  const node = CLP_ROOT.getElementById('clp-setup-state');
  if (!node) return null;
  try { return JSON.parse(node.textContent || '{}'); } catch (error) { return null; }
}

function setupReadContext() {
  const state = setupReadState();
  return (state && state.context) || null;
}

function setupAnnounce(text) {
  const el = CLP_ROOT.getElementById('setup-announce');
  if (!el) return;
  el.textContent = '';
  setTimeout(function () { el.textContent = text; }, 30);
}

function setupFlash(el, cls, ms) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
  setTimeout(function () { el.classList.remove(cls); }, ms || 1100);
}

function setupGuides() {
  return Array.from(CLP_ROOT.querySelectorAll('[data-setup-guide]'));
}

function setupRow(guide, stepId) {
  return guide.querySelector('[data-setup-step="' + CSS.escape(stepId) + '"]');
}

/** The first started guide that lists the step, which more than one may. */
function setupGuideOf(stepId) {
  return setupGuides().find(function (guide) { return setupRow(guide, stepId); }) || null;
}

function setupSetHash(id) {
  if (history.replaceState) history.replaceState(null, '', id ? '#' + encodeURIComponent(id) : location.pathname + location.search);
}

function setupMinimized(guide) {
  return guide.classList.contains('is-min');
}

function setupSetMinimized(guide, minimized) {
  guide.classList.toggle('is-min', minimized);
  guide.querySelector('[data-setup-minimize]').setAttribute('aria-expanded', minimized ? 'false' : 'true');
  guide.querySelector('ol').hidden = minimized;
}

function setupSetStepOpen(guide, stepId) {
  clpSetupOpen[guide.dataset.setupGuide] = stepId || '';
  guide.querySelectorAll('[data-setup-step]').forEach(function (row) {
    const head = row.querySelector('[data-setup-toggle]');
    if (!head) return;
    const isOpen = row.dataset.setupStep === stepId;
    row.classList.toggle('is-open', isOpen);
    head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    row.querySelector('.setup-step-body').hidden = !isOpen;
  });
}

/** Opens a step, or for a locked one the step it waits on, which its guide always lists. A skipped one has only its Undo. */
function setupJumpTo(guide, targetId) {
  const targetRow = guide && setupRow(guide, targetId);
  if (!targetRow) return;
  setupSetMinimized(guide, false);
  if (targetRow.dataset.setupState === 'blocked') {
    const need = targetRow.querySelector('[data-setup-jump]');
    if (need && need.dataset.setupJump !== targetId) setupJumpTo(guide, need.dataset.setupJump);
    return;
  }
  if (targetRow.dataset.setupState === 'skipped') {
    setupFlash(targetRow, 'is-flash', 1500);
  } else {
    setupSetStepOpen(guide, targetId);
    setupSetHash(targetId);
  }

  const control = targetRow.querySelector('.setup-host-input')
    || targetRow.querySelector('.setup-step-body .btn-primary')
    || targetRow.querySelector('.setup-step-body .btn')
    || targetRow.querySelector('button');
  if (control) {
    const rect = control.getBoundingClientRect();
    if (rect.top < 12 || rect.bottom > window.innerHeight - 12) {
      control.scrollIntoView({ block: 'center', behavior: setupCalm() ? 'auto' : 'smooth' });
    }
    control.focus({ preventScroll: true });
    if (control.classList.contains('setup-host-input') || control.classList.contains('btn')) {
      setupFlash(control, 'is-pulse', 800);
    }
  }

  const targetTitleEl = targetRow.querySelector('.setup-title');
  const title = targetTitleEl ? targetTitleEl.textContent.replace(/^(Done|Open|Does not apply):\s*/, '').trim() : targetId;
  setupAnnounce('Moved to ' + title + '.');
}

function setupApplyPasskeyOrigin() {
  const isIp = /^[\d.]+$|^\[/.test(location.hostname);
  const standardHttpsPort = !location.port || location.port === '443';
  const usable = Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext && location.protocol === 'https:' && !isIp && standardHttpsPort);
  const ctx = setupReadContext();
  const configuredDomain = ctx && ctx.customDomain && ctx.customDomain.name ? String(ctx.customDomain.name).toLowerCase() : '';
  // Never unlock on an alternate origin when CloudPanel already has a custom domain waiting on its certificate.
  const originMatches = !configuredDomain || configuredDomain === location.hostname.toLowerCase();
  const blocked = CLP_ROOT.querySelector('[data-setup-panel="passkeys"] [data-setup-passkey-blocked]');
  if (blocked && usable && originMatches) {
    const box = CLP_ROOT.querySelector('[data-setup-panel="passkeys"] [data-setup-blocked-box]');
    const head = CLP_ROOT.querySelector('[data-setup-panel="passkeys"] [data-setup-passkey-head]');
    if (box) box.hidden = true;
    if (head) head.hidden = false;
    blocked.hidden = false;
    const note = blocked.querySelector('[data-setup-passkey-note]');
    if (note) note.textContent = 'This browser is already on ' + location.origin + ', which supports passkeys directly.';
  }
  const live = CLP_ROOT.querySelector('[data-setup-passkey-live]');
  if (live) {
    const domain = live.dataset.customDomain;
    const warn = live.querySelector('[data-setup-origin-warn]');
    const link = live.querySelector('[data-setup-passkey-link]');
    if (domain && location.origin !== 'https://' + domain) {
      if (warn) {
        warn.textContent = 'Passkeys bind permanently to the address you add them on. Open CloudPanel at https://' + domain + ' before adding a key.';
        warn.hidden = false;
      }
      if (link) {
        const target = new URL(link.getAttribute('href') || '/security', location.href);
        link.href = 'https://' + domain + target.pathname + target.search + target.hash;
        link.textContent = 'Open https://' + domain + '/security';
      }
    }
  }
}

function setupSnapshotDom() {
  const guides = {};
  setupGuides().forEach(function (guide) {
    const states = {};
    guide.querySelectorAll('[data-setup-step]').forEach(function (row) {
      states[row.dataset.setupStep] = row.dataset.setupState;
    });
    guides[guide.dataset.setupGuide] = { title: guide.querySelector('h2').textContent, states: states, minimized: setupMinimized(guide) };
  });
  // What was settled of a name not saved yet, which its fields alone do not tell.
  const hosts = {};
  CLP_ROOT.querySelectorAll('[data-setup-host]').forEach(function (form) {
    hosts[form.elements.namedItem('name').id] = { named: form.dataset.setupNamed, zone: form.dataset.setupZone };
  });
  return { guides: guides, open: Object.assign({}, clpSetupOpen), hosts: hosts };
}

function setupAnimateDiff(guide, before) {
  guide.querySelectorAll('[data-setup-step]').forEach(function (row) {
    if (before.states[row.dataset.setupStep] === 'blocked' && row.dataset.setupState !== 'blocked') setupFlash(row, 'is-flash', 1500);
  });
}

/**
 * The step or Action needed item a pop-up link named, in view, with an Action
 * needed item's Fix button pulsed. `moved`: the address changed under the
 * page, so focus follows it.
 */
function setupShowTarget(id, moved) {
  const action = id.indexOf('action:') === 0;
  const guide = action ? null : setupGuideOf(id);
  const row = action
    ? CLP_ROOT.querySelector('[data-setup-action="' + CSS.escape(id.slice(7)) + '"]')
    : guide && setupRow(guide, id);
  // A locked step's prerequisite has already been brought forward.
  if (!row || row.dataset.setupState === 'blocked') return;
  const control = row.querySelector(action ? '.btn' : 'button');
  row.scrollIntoView({ block: 'nearest' });
  if (moved && control) control.focus({ preventScroll: true });
  if (action) setupFlash(control, 'is-pulse', 800);
}

function setupInitPage(before, moved) {
  const state = setupReadState();
  if (state && state.badge) clpGuide.badge(state.badge);
  const access = CLP_ROOT.getElementById('clp-access-tab');
  if (access && state && typeof state.access === 'boolean') access.hidden = !state.access;
  let fromHash = '';
  if (!before) {
    try { fromHash = decodeURIComponent((location.hash || '').replace(/^#/, '')); } catch (error) { fromHash = ''; }
  }
  setupInitGuides(before, fromHash);
  CLP_ROOT.querySelectorAll('[data-setup-host]').forEach(function (form) {
    const last = before && before.hosts[form.elements.namedItem('name').id];
    if (last && last.named !== undefined) form.dataset.setupNamed = last.named;
    if (last && last.zone !== undefined) form.dataset.setupZone = last.zone;
    setupHostEdited(form);
  });
  if (fromHash) setupShowTarget(fromHash, moved);
}

function setupInitGuides(before, fromHash) {
  clpSetupOpen = {};
  setupGuides().forEach(function (guide) {
    const name = guide.dataset.setupGuide;
    const openRow = guide.querySelector('[data-setup-step].is-open');
    let open = openRow ? openRow.dataset.setupStep : '';
    const last = before && before.guides[name];
    if (last) {
      // Keeps the operator's open step, or none, unless a step changed under it.
      const kept = before.open[name];
      const keptRow = kept && setupRow(guide, kept);
      const same = Array.from(guide.querySelectorAll('[data-setup-step]')).every(function (row) {
        return last.states[row.dataset.setupStep] === row.dataset.setupState;
      });
      if (kept === '' ? same : keptRow && keptRow.dataset.setupState === last.states[kept] && keptRow.dataset.setupState !== 'blocked') open = kept;
    }
    setupSetStepOpen(guide, open);
    if (last) setupAnimateDiff(guide, last);
  });
  if (before) setupKeepMinimized(before);
  const linked = fromHash && setupGuideOf(fromHash);
  if (linked) setupSetMinimized(linked, false);
  if (linked && setupRow(linked, fromHash).dataset.setupState === 'blocked') setupJumpTo(linked, fromHash);
  else if (linked) setupSetStepOpen(linked, fromHash);
  setupApplyPasskeyOrigin();
}

/** As they were before the page was drawn anew, unless the one that was open is over: then the first is, as on a new page. */
function setupKeepMinimized(before) {
  const names = Object.keys(before.guides);
  const wasOpen = names.filter(function (name) { return !before.guides[name].minimized; });
  const guides = setupGuides();
  const gone = wasOpen.length && !guides.some(function (guide) { return wasOpen.indexOf(guide.dataset.setupGuide) !== -1; });
  if (gone) return;
  guides.forEach(function (guide) {
    const last = before.guides[guide.dataset.setupGuide];
    if (last) setupSetMinimized(guide, last.minimized);
  });
}

async function setupFetch(url, body, fallbackError) {
  const options = { credentials: 'same-origin', headers: { Accept: 'application/json' } };
  if (body !== undefined && body !== null) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.headers['X-CLP-Addons-CSRF'] = csrf();
    options.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(url, options);
  let reply = null;
  try { reply = await response.json(); } catch (error) {}
  if (!response.ok || !reply || !reply.ok) {
    throw new Error((reply && reply.error) || fallbackError || ('the server could not do this (error ' + response.status + ')'));
  }
  return reply;
}

async function setupApi(body, fresh) {
  return (await setupFetch('/addons/api/setup' + (fresh ? '?fresh=1' : ''), body)).data;
}

/** Where the keyboard was: a control Setup draws anew, its step and its guide. */
function setupPlaceOf(control) {
  const step = control.closest('[data-setup-step]');
  const guide = control.closest('[data-setup-guide]');
  const mark = Array.from(control.attributes).find(function (attribute) { return attribute.name.indexOf('data-setup-') === 0; });
  return {
    step: step ? step.dataset.setupStep : '',
    guide: guide ? guide.dataset.setupGuide : '',
    control: mark ? '[' + mark.name + '="' + CSS.escape(mark.value) + '"]' : '',
    share: Boolean(control.closest('.setup-share, .setup-share-line')),
  };
}

/** What takes the focus once the page is drawn anew: the same control, else the nearest thing to it that is left. */
function setupNextFocus(root, place, body) {
  const heading = root.querySelector('.setup-picker h2') || root.querySelector('h1');
  if (place.share) return root.querySelector('.setup-share-line input') || heading;
  const guide = place.guide && setupGuides().find(function (each) { return each.dataset.setupGuide === place.guide; });
  if (place.guide && !guide) {
    const row = root.querySelector('[data-setup-pick="' + CSS.escape(place.guide) + '"]');
    return (row && row.querySelector('button')) || row || heading;
  }
  const row = guide && place.step && setupRow(guide, place.step);
  const same = place.control && (row || guide || root).querySelector(place.control);
  if (same && same.getClientRects().length) return same;
  if (!guide) return heading;
  if (setupMinimized(guide)) return guide.querySelector('[data-setup-minimize]');
  const undone = body && (body.unskip);
  const next = row && (undone || row.dataset.setupState === 'todo') ? row : guide.querySelector('.is-open') || row;
  return (next && next.querySelector('button')) || guide.querySelector('[data-setup-stop]');
}

/** Hands the focus a repaint dropped to what stands in its place; one that went elsewhere meanwhile stays. */
function setupKeepFocus(root, place, body) {
  const active = CLP_ROOT.activeElement;
  if (!place || (active && active !== document.body)) return;
  const target = setupNextFocus(root, place, body);
  if (!target) return;
  if (!target.matches('a, button, input')) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'nearest' });
}

/** `from`: the control that asked, which being disabled may have lost the focus already. */
async function setupRefresh(body, fresh, from) {
  const root = CLP_ROOT.getElementById('setup-page-root');
  if (!root) return;
  const ticket = ++clpSetupRefreshTicket;
  const data = await setupApi(body, fresh);
  if (ticket === clpSetupRefreshTicket) setupDraw(root, data, body, from);
  return data;
}

/** What `cfAfterTokenEdit` runs. */
function setupTokenCheck() {
  return {
    root: 'setup-page-root',
    // A refresh asked for before the token was read anew must not draw over this one.
    read: function () { clpSetupRefreshTicket++; return setupApi(null, true); },
    paint: function (data) { setupDraw(CLP_ROOT.getElementById('setup-page-root'), data); },
  };
}

function setupDraw(root, data, body, from) {
  const before = setupSnapshotDom();
  const active = CLP_ROOT.activeElement;
  const focused = active && root.contains(active) ? active : from;
  const place = focused ? setupPlaceOf(focused) : null;
  repaintView(root, data.html);
  setupInitPage(before);
  Object.keys(before.guides).forEach(function (name) {
    // Its row says when a guide ended because nothing is open, not because it was stopped.
    const ended = !(body && body.stop) && root.querySelector('[data-setup-pick="' + CSS.escape(name) + '"][data-setup-ended]');
    if (!ended) return;
    const title = before.guides[name].title;
    notify(ended.dataset.setupEnded === 'skipped' ? 'You skipped every step of ' + title + '.' : 'You finished ' + title + '.', 'ok');
  });
  if (body && body.start) setupShowStarted(body.start);
  setupKeepFocus(root, place, body);
}

function setupRandomLabel() {
  const first = 'abcdefghjkmnpqrstuvwxyz';
  const rest = 'abcdefghjkmnpqrstuvwxyz23456789';
  const pick = function (alphabet) {
    const limit = Math.floor(256 / alphabet.length) * alphabet.length;
    const buf = new Uint8Array(1);
    let n = 256;
    while (n >= limit) { crypto.getRandomValues(buf); n = buf[0]; }
    return alphabet[n % alphabet.length];
  };
  let out = pick(first);
  for (let i = 1; i < 8; i++) out += pick(rest);
  return out;
}

function setupCopy(value, okMsg, failMsg) {
  if (!value) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value)
      .then(function () { notify(okMsg, 'ok'); })
      .catch(function () { notify(failMsg, 'warn'); });
  } else {
    notify(failMsg, 'warn');
  }
}

function setupCopyText(value) {
  setupCopy(value, 'Copied ' + value + '.', 'Copy ' + value + ' manually.');
}

function setupCopyAndOpen(value, url) {
  setupCopy(value, 'Copied ' + value + '. Paste it under Custom Domain.', 'Copy ' + value + ' manually for Custom Domain.');
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** The name in the field, without what surrounds a pasted one. */
function setupHostTyped(form) {
  return form.elements.namedItem('name').value.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
}

/** The name and the domain chosen beside it, "." for none; empty until one is chosen. */
function setupHostName(form) {
  const name = setupHostTyped(form);
  const zone = form.elements.namedItem('zone');
  if (!name || !zone || zone.value === '.') return name;
  return zone.value && name + '.' + zone.value;
}

/** Save shows only while there is something to save. */
function setupHostEdited(form) {
  const saved = form.dataset.setupHost;
  form.querySelector('button[type="submit"]').hidden = Boolean(saved) && setupHostName(form) === saved;
}

/**
 * Makes the choice beside a typed or pasted name agree with it. A connected
 * domain stands as it is, and a name under one is split. Any other with a dot
 * can be whole or in front of a domain, so that has to be chosen for it.
 */
function setupHostSettle(form, chosen) {
  const zone = form.elements.namedItem('zone');
  if (!zone) return;
  const name = setupHostTyped(form);
  // One already split stays, also when what is left ends in another connected domain.
  if (form.dataset.setupNamed !== name) delete form.dataset.setupNamed;
  const zones = Array.from(zone.options, function (each) { return each.value; }).filter(function (each) { return each && each !== '.'; });
  const under = zones.filter(function (each) { return name.endsWith('.' + each); }).sort(function (a, b) { return b.length - a.length; })[0];
  // "As typed" was chosen here for a connected domain, so it goes once that is corrected.
  const before = form.dataset.setupZone;
  if (before !== undefined && !zones.includes(name)) {
    delete form.dataset.setupZone;
    if (!chosen && zone.value === '.') zone.value = before;
  }
  if (zones.includes(name)) {
    if (zone.value !== '.') form.dataset.setupZone = zone.value;
    zone.value = '.';
  } else if (under && form.dataset.setupNamed !== name) {
    zone.value = under;
    form.dataset.setupNamed = form.elements.namedItem('name').value = name.slice(0, -under.length - 1);
  } else if (chosen) form.dataset.setupNamed = name;
  else if (name.includes('.') && zone.value !== '.' && form.dataset.setupNamed !== name && setupHostName(form) !== form.dataset.setupHost) zone.value = '';
}

function setupRandomPanelHost(button) {
  const input = button.form.elements.namedItem('name');
  input.value = setupRandomLabel();
  setupHostEdited(button.form);
  setupAnnounce(input.value);
}

function setupReviewLines(review) {
  const labels = { create: 'Create', update: 'Update', delete: 'Delete', note: 'Note' };
  const lines = [];
  (review.sites || []).forEach(function (plan) {
    (plan.problems || []).forEach(function (problem) {
      lines.push((plan.domain ? plan.domain + ': ' : '') + problem);
    });
    (plan.changes || []).forEach(function (change) {
      const verb = labels[change.action] || change.action || 'Change';
      const detail = change.detail ? ' (' + change.detail + ')' : '';
      const before = change.before ? ' [now: ' + change.before + ']' : '';
      lines.push((plan.domain ? plan.domain + ': ' : '') + verb + ' ' + change.subject + detail + before);
    });
  });
  return lines;
}

async function setupSavePanelHostName(name, source) {
  if (!name) return;
  if (source) source.disabled = true;
  try {
    const reply = await setupFetch('/addons/dns/api/panel-host', { name: name });
    const review = reply.data && reply.data.review;
    if (review) {
      const details = setupReviewLines(review);
      if (review.blocked || !review.token) {
        const message = [review.text].concat(details).filter(Boolean).join(' ') || ('Could not save ' + name + '.');
        throw new Error(message);
      }
      const promptText = [reply.data.notice, review.text].filter(Boolean).join(' ');
      const accepted = await confirmAction({
        title: review.title || ('Apply DNS changes for ' + name + '?'),
        text: promptText,
        details: details,
        confirmLabel: review.confirmLabel || 'Apply changes',
        danger: Boolean(review.danger),
      });
      if (!accepted) {
        if (source) source.disabled = false;
        return;
      }
      const confirmed = await setupFetch('/addons/dns/api/confirm', { token: review.token }, 'Could not apply DNS change');
      if (confirmed.data && confirmed.data.review) {
        throw new Error(confirmed.data.error || 'The DNS plan changed before confirmation. Open DNS to review it.');
      }
      notify((confirmed.data && confirmed.data.notice) || ('DNS points ' + name + ' at this server.'), 'ok');
    } else {
      notify((reply.data && reply.data.notice) || ('Saved ' + name + '.'), 'ok');
    }
    await setupRefresh(null, true, source);
  } catch (error) {
    notify(error.message, 'error');
    if (source) source.disabled = false;
  }
}

function setupSavePanelHost(event) {
  event.preventDefault();
  const form = event.currentTarget;
  setupHostSettle(form);
  setupHostEdited(form);
  const name = setupHostName(form);
  if (!name) form.reportValidity();
  if (!name || name === form.dataset.setupHost) return;
  setupSavePanelHostName(name, form.querySelector('button[type="submit"]'));
}

async function setupRunInline(target) {
  const url = target.dataset.setupInlineUrl;
  const rawBody = target.dataset.setupInlineBody;
  const doneMessage = target.dataset.setupInlineDone || 'Saved.';
  target.disabled = true;
  try {
    await setupFetch(url, rawBody || '{}');
    if (url === '/addons/panel-tweaks/api/tweaks') {
      try { localStorage.setItem('clp_tweaks_rev', String(Date.now())); } catch (error) {}
    }
    notify(doneMessage, 'ok');
    await setupRefresh(null, true, target);
  } catch (error) {
    target.disabled = false;
    notify(error.message, 'error');
  }
}

function setupPostUsageSharing(enabled, first) {
  return setupFetch('/addons/api/usage-sharing', first ? { enabled: enabled, first: true } : { enabled: enabled });
}

async function setupAnswerUsageSharing(button) {
  const enabled = button.dataset.setupShare === 'on';
  const buttons = Array.from(button.parentNode.querySelectorAll('[data-setup-share]'));
  buttons.forEach(function (each) { each.disabled = true; });
  try {
    const reply = await setupPostUsageSharing(enabled, true);
    if (reply.data && typeof reply.data.enabled === 'boolean' && reply.data.enabled !== enabled) notify('Another administrator already answered. Setup now shows their answer.', 'error');
    else announce(enabled ? 'The daily update check now shares addon usage.' : 'Addon usage will not be shared.');
    await setupRefresh(null, false, button);
  } catch (error) {
    buttons.forEach(function (each) { each.disabled = false; });
    notify(error.message, 'error');
  }
}

/** Left enabled while it works, so focus stays on it and the pop-up hands it back when it closes. */
async function setupGuideAgain(button) {
  if (clpSetupGuideBusy) return;
  clpSetupGuideBusy = true;
  button.setAttribute('aria-disabled', 'true');
  try {
    await setupFetch('/addons/api/setup', { firstRun: 'reset' });
    if (await clpGuide.again() === null) throw new Error('The pop-up could not load. Reload the page and try again.');
  } catch (error) {
    notify(error.message, 'error');
  }
  button.removeAttribute('aria-disabled');
  clpSetupGuideBusy = false;
}

async function setupToggleUsageSharing(input) {
  input.disabled = true;
  try {
    await setupPostUsageSharing(input.checked);
    announce(input.checked ? 'The daily update check now shares addon usage.' : 'Usage sharing is off.');
    await setupRefresh(null, false, input);
  } catch (error) {
    input.checked = !input.checked;
    notify(error.message, 'error');
  }
  input.disabled = false;
}

async function setupHandleClick(event) {
  const guide = event.target.closest && event.target.closest('[data-setup-guide]');
  const jump = event.target.closest && event.target.closest('[data-setup-jump]');
  if (jump) {
    setupJumpTo(guide, jump.dataset.setupJump);
    return;
  }
  const minimize = event.target.closest && event.target.closest('[data-setup-minimize]');
  if (minimize) {
    setupSetMinimized(guide, !setupMinimized(guide));
    return;
  }
  const toggle = event.target.closest && event.target.closest('[data-setup-toggle]');
  if (toggle && guide) {
    const id = toggle.dataset.setupToggle;
    const next = clpSetupOpen[guide.dataset.setupGuide] === id ? '' : id;
    setupSetStepOpen(guide, next);
    setupSetHash(next);
    return;
  }
  const copyBtn = event.target.closest && event.target.closest('[data-setup-copy]');
  if (copyBtn) {
    setupCopyText(copyBtn.dataset.setupCopy);
    return;
  }
  const copyOpen = event.target.closest && event.target.closest('[data-setup-copy-open]');
  if (copyOpen) {
    setupCopyAndOpen(copyOpen.dataset.setupCopyOpen, copyOpen.dataset.setupOpenUrl || '/admin/settings');
    return;
  }
  const adopt = event.target.closest && event.target.closest('[data-setup-adopt-host]');
  if (adopt) {
    setupSavePanelHostName(adopt.dataset.setupAdoptHost, adopt);
    return;
  }
  const randomHost = event.target.closest && event.target.closest('[data-setup-random-host]');
  if (randomHost) {
    setupRandomPanelHost(randomHost);
    return;
  }
  const inline = event.target.closest && event.target.closest('[data-setup-inline-url]');
  if (inline) {
    setupRunInline(inline);
    return;
  }
  const share = event.target.closest && event.target.closest('[data-setup-share]');
  if (share) {
    setupAnswerUsageSharing(share);
    return;
  }
  const again = event.target.closest && event.target.closest('[data-setup-guide-again]');
  if (again) {
    setupGuideAgain(again);
    return;
  }
  const token = event.target.closest && event.target.closest('[data-setup-token]');
  if (token) {
    cfAfterTokenEdit(setupTokenCheck);
    return;
  }
  const refresh = event.target.closest && event.target.closest('[data-setup-refresh]');
  if (refresh) {
    refresh.disabled = true;
    setupRefresh(null, true, refresh).catch(function (error) { notify(error.message, 'error'); refresh.disabled = false; });
    return;
  }
  const pref = event.target.closest && event.target.closest('[data-setup-skip], [data-setup-unskip], [data-setup-start], [data-setup-stop]');
  if (!pref) return;
  const body = {};
  ['Skip', 'Unskip', 'Start', 'Stop'].forEach(function (name) {
    if (pref.dataset['setup' + name]) body[name.toLowerCase()] = pref.dataset['setup' + name];
  });
  pref.disabled = true;
  try {
    await setupRefresh(body, false, pref);
  } catch (error) {
    pref.disabled = false;
    notify(error.message, 'error');
  }
}

/** The guide just started, in view with the focus on its first open step. */
function setupShowStarted(name) {
  const guide = CLP_ROOT.getElementById('setup-guide-' + name);
  if (!guide) return;
  setupSetMinimized(guide, false);
  guide.scrollIntoView({ block: 'start', behavior: setupCalm() ? 'auto' : 'smooth' });
  const head = guide.querySelector('.is-open [data-setup-toggle]');
  if (head) head.focus({ preventScroll: true });
}

(function () {
  const root = CLP_ROOT.getElementById('setup-page-root');
  if (!root) return;
  root.addEventListener('click', setupHandleClick);
  ['input', 'change'].forEach(function (type) {
    root.addEventListener(type, function (event) {
      const form = event.target.form;
      if (!form || form.dataset.setupHost === undefined) return;
      if (type === 'change') setupHostSettle(form, event.target.name === 'zone');
      setupHostEdited(form);
    });
  });
  window.addEventListener('hashchange', function () { setupInitPage(null, true); });
  // An answer in the pop-up shows here once it has closed, before its link moves the page.
  window.addEventListener('clp-setup-guide-closed', function (event) {
    if (!event.detail || !event.detail.changed) return;
    event.preventDefault();
    setupRefresh(null, false).catch(function () {}).then(function () { event.detail.go(); });
  });
  window.addEventListener('focus', function () {
    if (Date.now() - clpSetupLastFocusCheck < 4000) return;
    clpSetupLastFocusCheck = Date.now();
    setupRefresh(null, true).catch(function () {});
  });
  setupInitPage();
})();
