let clpSetupOpen = {};
let clpSetupLastFocusCheck = 0;
let clpSetupRefreshTicket = 0;
let clpSetupGuideBusy = false;

const SETUP_MARK_TODO = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="none" stroke="var(--muted)" stroke-width="1.6"/></svg>';
const SETUP_MARK_HERE = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="var(--panel)" stroke="var(--accent)" stroke-width="1.8"/><circle cx="8" cy="8" r="3" fill="var(--accent)"/></svg>';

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

function setupSetStepOpen(guide, stepId) {
  clpSetupOpen[guide.dataset.setupGuide] = stepId || '';
  guide.querySelectorAll('[data-setup-step]').forEach(function (row) {
    const state = row.dataset.setupState;
    if (state === 'blocked') return;
    const isOpen = row.dataset.setupStep === stepId;
    row.classList.toggle('is-open', isOpen);
    const head = row.querySelector('[data-setup-toggle]');
    if (head) head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    const body = row.querySelector('.setup-step-body');
    if (body) body.hidden = !isOpen;
    const aside = row.querySelector('.setup-step-aside');
    if (aside) aside.hidden = isOpen;
    if (state === 'todo') {
      const mark = row.querySelector('.setup-mark');
      if (mark) mark.innerHTML = isOpen ? SETUP_MARK_HERE : SETUP_MARK_TODO;
    }
  });
}

/** Opens a step, or for a locked one the step it waits on, which its guide always lists. */
function setupJumpTo(guide, targetId, fromStepId) {
  const targetRow = guide && setupRow(guide, targetId);
  if (!targetRow) return;
  if (targetRow.dataset.setupState === 'blocked') {
    const need = targetRow.querySelector('[data-setup-jump]');
    if (need && need.dataset.setupJump !== targetId) setupJumpTo(guide, need.dataset.setupJump, targetId);
    return;
  }
  setupSetStepOpen(guide, targetId);
  setupSetHash(targetId);

  const control = targetRow.querySelector('.setup-host-input')
    || targetRow.querySelector('.setup-step-body .btn-primary')
    || targetRow.querySelector('.setup-step-body .btn')
    || targetRow.querySelector('[data-setup-toggle]');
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
  setupFlash(targetRow.querySelector('.setup-unlocks'), 'is-pulse', 1200);

  if (fromStepId) {
    const rows = Array.from(guide.querySelectorAll('[data-setup-step]'));
    const a = rows.indexOf(targetRow);
    const b = rows.indexOf(setupRow(guide, fromStepId));
    if (a >= 0 && b > a) {
      rows.slice(a, b + 1).forEach(function (el, idx) {
        setupFlash(el, idx === 0 ? 'trace-from' : idx === b - a ? 'trace-to' : 'trace-mid', 1000);
      });
    }
  }
  const targetTitleEl = targetRow.querySelector('.setup-step-title');
  const title = targetTitleEl ? targetTitleEl.textContent.replace(/^(Done|Open|Skipped|Waiting|Does not apply):\s*/, '').trim() : targetId;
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
    const branches = {};
    guide.querySelectorAll('[data-setup-step]').forEach(function (row) {
      states[row.dataset.setupStep] = row.dataset.setupState;
      if (row.dataset.setupBranchOf) branches[row.dataset.setupStep] = row.dataset.setupBranchOf;
    });
    guides[guide.dataset.setupGuide] = { title: guide.querySelector('h2').textContent, states: states, branches: branches };
  });
  return { guides: guides, open: Object.assign({}, clpSetupOpen) };
}

function setupAnimateDiff(guide, before) {
  if (setupCalm()) return;
  const freed = [];
  const parentsToDraw = new Set();
  guide.querySelectorAll('[data-setup-step]').forEach(function (row) {
    const id = row.dataset.setupStep;
    const now = row.dataset.setupState;
    const prev = before.states[id];
    if (prev && prev !== now) setupFlash(guide.querySelector('[data-setup-seg="' + CSS.escape(id) + '"]'), 'is-changed', 1000);
    if (prev === 'blocked' && now !== 'blocked') {
      freed.push({ row: row, parent: before.branches[id] || '' });
      if (before.branches[id]) parentsToDraw.add(before.branches[id]);
    }
  });
  freed.forEach(function (entry, idx) {
    entry.row.classList.add('just-unlocked');
    if (entry.parent) {
      entry.row.style.setProperty('--d', ((idx + 1) * 90) + 'ms');
      entry.row.classList.add('just-promoted');
      const ghost = document.createElement('span');
      ghost.className = 'setup-arm is-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      entry.row.insertBefore(ghost, entry.row.firstChild);
    }
  });
  parentsToDraw.forEach(function (parentId) {
    const parentRow = setupRow(guide, parentId);
    if (parentRow) parentRow.classList.add('rail-draw');
  });
  if (freed.length) {
    setTimeout(function () {
      guide.querySelectorAll('.just-unlocked, .just-promoted, .rail-draw').forEach(function (el) {
        el.classList.remove('just-unlocked', 'just-promoted', 'rail-draw');
        el.style.removeProperty('--d');
      });
      guide.querySelectorAll('.setup-arm.is-ghost').forEach(function (el) { el.remove(); });
    }, 1600);
  }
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
  const control = row.querySelector(action ? '.setup-action-cta .btn' : '[data-setup-toggle]');
  row.scrollIntoView({ block: 'nearest' });
  if (moved && control) control.focus({ preventScroll: true });
  if (action) setupFlash(control, 'is-pulse', 800);
}

function setupInitPage(before, moved) {
  const state = setupReadState();
  if (state && state.badge) clpGuide.badge(state.badge);
  if (!before && state && typeof clpSetupShow === 'function') clpSetupShow(state.show, state.attention);
  let fromHash = '';
  if (!before) {
    try { fromHash = decodeURIComponent((location.hash || '').replace(/^#/, '')); } catch (error) { fromHash = ''; }
  }
  setupInitGuides(before, fromHash);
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
  const linked = fromHash && setupGuideOf(fromHash);
  if (linked && setupRow(linked, fromHash).dataset.setupState === 'blocked') setupJumpTo(linked, fromHash);
  else if (linked) setupSetStepOpen(linked, fromHash);
  setupApplyPasskeyOrigin();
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
    throw new Error((reply && reply.error) || fallbackError || ('request failed with ' + response.status));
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
  const heading = root.querySelector('h1');
  if (place.share) return root.querySelector('.setup-share-line input') || heading;
  const guide = place.guide && setupGuides().find(function (each) { return each.dataset.setupGuide === place.guide; });
  if (place.guide && !guide) {
    const row = root.querySelector('[data-setup-pick="' + CSS.escape(place.guide) + '"]');
    return (row && row.querySelector('.btn')) || row || heading;
  }
  const row = guide && place.step && setupRow(guide, place.step);
  const same = place.control && (row || guide || root).querySelector(place.control);
  if (same && same.getClientRects().length) return same;
  if (!guide) return heading;
  const undone = body && (body.unskip || body.unmark);
  const next = row && (undone || row.dataset.setupState === 'todo') ? row : guide.querySelector('.is-open') || row;
  return (next && next.querySelector('.setup-step-head')) || guide.querySelector('[data-setup-stop]');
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
  if (ticket !== clpSetupRefreshTicket) return data;
  const before = setupSnapshotDom();
  const active = CLP_ROOT.activeElement;
  const focused = active && root.contains(active) ? active : from;
  const place = focused ? setupPlaceOf(focused) : null;
  repaintView(root, data.html);
  // The badge first: for another administrator it drops the link state kept for the last one.
  setupInitPage(before);
  if (typeof clpSetupShow === 'function') clpSetupShow(data.show, data.attention, true);
  Object.keys(before.guides).forEach(function (name) {
    // Its row says when a guide ended because nothing is open, not because it was stopped.
    const ended = !(body && body.stop) && root.querySelector('[data-setup-pick="' + CSS.escape(name) + '"][data-setup-ended]');
    if (!ended) return;
    const title = before.guides[name].title;
    notify(ended.dataset.setupEnded === 'skipped' ? 'You skipped every step of ' + title + '.' : 'You finished ' + title + '.', 'ok');
  });
  if (body && body.start) setupShowStarted(body.start);
  setupKeepFocus(root, place, body);
  return data;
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

function setupRandomPanelHost(button) {
  const input = button.form && button.form.querySelector('.setup-host-input');
  if (!input) return;
  const ctx = setupReadContext();
  const zones = ((ctx && ctx.dnsZones) || []).slice().sort(function (a, b) { return b.length - a.length; });
  const clean = input.value.trim().toLowerCase().replace(/\.+$/, '');
  let base = '';
  if (clean && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(clean)) {
    const matchedZone = zones.find(function (zone) { return clean === zone || clean.endsWith('.' + zone); });
    const reusing = input.dataset.randomBase && input.dataset.randomValue && clean === input.dataset.randomValue;
    base = matchedZone || (reusing ? input.dataset.randomBase : clean);
  } else if (zones.length === 1) {
    base = zones[0];
  }
  if (!base) {
    input.focus();
    notify('Enter your domain first, such as example.com, then choose Random.', 'warn');
    return;
  }
  const generated = setupRandomLabel() + '.' + base;
  input.dataset.randomBase = base;
  input.dataset.randomValue = generated;
  input.value = generated;
  input.focus();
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
        throw new Error('The DNS plan changed before confirmation. Open DNS to review it.');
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
  const name = form.elements.namedItem('name').value.trim();
  if (!name) return;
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
    else notify(enabled ? 'The daily update check now shares addon usage.' : 'Addon usage will not be shared.', 'ok');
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
    notify(input.checked ? 'The daily update check now shares addon usage.' : 'Usage sharing is off; the daily update check no longer sends usage.', 'ok');
    await setupRefresh(null, false, input);
  } catch (error) {
    input.checked = !input.checked;
    notify(error.message, 'error');
  }
  input.disabled = false;
}

async function setupEnableAddon(addon, target) {
  target.disabled = true;
  try {
    const reply = await setupFetch('/addons/api/addons/' + encodeURIComponent(addon) + '/enable', '{}');
    const id = reply.data && reply.data.jobId;
    if (!id) throw new Error('the manager did not start a job');
    const existing = reply.data.existing === true;
    const running = existing ? reply.data.job : null;
    const title = existing && running && typeof describeManagerJob === 'function'
      ? describeManagerJob(running)
      : 'Enabling ' + addon;
    const holder = target.closest('[data-manager-job-card]');
    if (holder && typeof showJob === 'function' && typeof watchJob === 'function') {
      showJob(title, holder);
      watchJob(id, holder, async function (job) {
        if (job.state === 'failed') {
          notify(job.error || ('Enabling ' + addon + ' failed.'), 'error');
          target.disabled = false;
          return;
        }
        notify('Enabled ' + (job.addon || addon) + '.', 'ok');
        await setupRefresh(null, true, target);
      });
    } else {
      await setupRefresh(null, true, target);
    }
  } catch (error) {
    target.disabled = false;
    notify(error.message, 'error');
  }
}

async function setupHandleClick(event) {
  const guide = event.target.closest && event.target.closest('[data-setup-guide]');
  const jump = event.target.closest && event.target.closest('[data-setup-jump]');
  if (jump) {
    setupJumpTo(guide, jump.dataset.setupJump, jump.dataset.setupFrom || '');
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
  const enable = event.target.closest && event.target.closest('[data-setup-enable]');
  if (enable) {
    setupEnableAddon(enable.dataset.setupEnable, enable);
    return;
  }
  const again = event.target.closest && event.target.closest('[data-setup-guide-again]');
  if (again) {
    setupGuideAgain(again);
    return;
  }
  const refresh = event.target.closest && event.target.closest('[data-setup-refresh]');
  if (refresh) {
    refresh.disabled = true;
    setupRefresh(null, true, refresh).catch(function (error) { notify(error.message, 'error'); refresh.disabled = false; });
    return;
  }
  const pref = event.target.closest && event.target.closest('[data-setup-skip], [data-setup-unskip], [data-setup-mark], [data-setup-unmark], [data-setup-start], [data-setup-stop]');
  if (!pref) return;
  const body = {};
  ['Skip', 'Unskip', 'Mark', 'Unmark', 'Start', 'Stop'].forEach(function (name) {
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
  guide.scrollIntoView({ block: 'start', behavior: setupCalm() ? 'auto' : 'smooth' });
  const head = guide.querySelector('.is-open [data-setup-toggle]');
  if (head) head.focus({ preventScroll: true });
}

(function () {
  const root = CLP_ROOT.getElementById('setup-page-root');
  if (!root) return;
  root.addEventListener('click', setupHandleClick);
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
