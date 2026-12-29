
// Where the elements of this page live: the document on a standalone addon
// page, and a shadow root on a page mounted into a CloudPanel site page, so
// that Bootstrap in the panel cannot reach this markup and these rules cannot
// reach the panel. Element lookups go through this; document APIs do not.
const CLP_ROOT = typeof CLP_MOUNT === 'undefined' ? document : CLP_MOUNT;

function syncTheme() {
  const dark = /(?:^|;\s*)theme=dark(?:;|$)/.test(document.cookie);
  document.documentElement.classList.toggle('dark', dark);
  const button = CLP_ROOT.getElementById('theme-switch');
  if (button) {
    button.setAttribute('aria-pressed', String(dark));
    button.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
  }
}
function toggleTheme() {
  const dark = !document.documentElement.classList.contains('dark');
  document.cookie = dark ? 'theme=dark; Path=/; SameSite=Lax' : 'theme=; Path=/; Max-Age=0; SameSite=Lax';
  syncTheme();
}
syncTheme();
window.addEventListener('pageshow', syncTheme);
window.addEventListener('focus', syncTheme);

let clpOpenMenu = null;

// A menu in the header: the account's, and Addons' on our own pages. A press
// or Tab outside it closes it, and so do Escape and opening the other.
function headerMenu(name, opened) {
  const button = CLP_ROOT.getElementById('clp-' + name + '-button');
  const list = CLP_ROOT.getElementById('clp-' + name + '-menu');
  if (!button || !list) return null;
  // False while only a resting mouse holds it open, so a click then keeps it.
  let held = false;
  let timer = 0;
  function show(open) {
    clearTimeout(timer);
    if (!open) held = false;
    if (list.hidden === !open) return;
    if (open && clpOpenMenu) clpOpenMenu(false);
    clpOpenMenu = open ? show : null;
    list.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open && opened) opened(button, list);
  }
  function within(node) { return button.contains(node) || list.contains(node); }
  button.addEventListener('click', function () {
    const open = list.hidden || !held;
    show(open);
    held = open;
  });
  // Not click: an iPhone sends none from a plain part of the page.
  document.addEventListener('pointerdown', function (event) { if (!within(event.target)) show(false); });
  // Not the focus arriving elsewhere: a repaint gives the page its own back under an open menu.
  document.addEventListener('keyup', function (event) {
    if (event.key === 'Tab' && !within(CLP_ROOT.activeElement)) show(false);
  });
  document.addEventListener('keydown', function (event) {
    if ((event.key !== 'Escape' && event.key !== 'Esc') || list.hidden) return;
    const inside = list.contains(CLP_ROOT.activeElement);
    show(false);
    if (inside) button.focus();
  });
  return {
    button: button,
    /** What the mouse does by resting: it neither opens a second menu nor closes one a click or the keyboard holds. */
    rest: function (open, delay) {
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (held || (open && clpOpenMenu)) return;
        if (!open && list.querySelector(':focus-visible')) held = true;
        else show(open);
      }, delay);
    },
  };
}
headerMenu('account', function (button, list) {
  const first = list.querySelector('a');
  if (first) first.focus();
});

(function () {
  // Placed under its button by hand: a phone's row of links scrolls, and would clip it.
  function place(button, list) {
    const at = button.getBoundingClientRect();
    list.style.top = at.bottom - button.closest('.clp-addon-header').getBoundingClientRect().top + 'px';
    list.style.setProperty('--clp-menu-x', at.left + 'px');
  }
  const menu = headerMenu('addons', place);
  if (!menu) return;
  window.addEventListener('resize', function () {
    const list = CLP_ROOT.getElementById('clp-addons-menu');
    if (!list.hidden) place(menu.button, list);
  });
  const area = menu.button.parentNode;
  // Whoever clicked CloudPanel's Addons link arrives with the mouse on this
  // button, so it has to have been elsewhere on the page first.
  let away = false;
  document.addEventListener('pointerover', function (event) { if (!area.contains(event.target)) away = true; });
  area.addEventListener('pointerenter', function (event) { if (away && event.pointerType === 'mouse') menu.rest(true, 80); });
  area.addEventListener('pointerleave', function (event) {
    away = true;
    if (event.pointerType === 'mouse') menu.rest(false, 250);
  });
})();

// The CSRF cookie is readable by this page on purpose; echoing it back in a
// header is what proves the request came from here and not another origin.
function csrf() {
  const m = document.cookie.match(/(?:^|;\s*)clp_addons_csrf=([^;]+)/);
  return m ? m[1] : '';
}

async function call(path, options) {
  const opts = Object.assign({ headers: {} }, options || {});
  opts.headers = Object.assign({ 'X-CLP-Addons-CSRF': csrf() }, opts.headers);
  // Every addon is served under a path on one hostname, so a bare '/api/...'
  // would reach the router rather than this addon; absolute '/addons/...'
  // paths target shared manager endpoints directly.
  const url = path.startsWith('/addons/') ? path : CLP_BASE + path;
  const res = await fetch(url, opts);
  // The gate sends an ended session to the sign-in page, which fetch follows
  // and reports as a good 200.
  if (res.redirected && new URL(res.url).pathname === '/login') {
    const ended = new Error('Your panel session ended. Reload the page to sign in again.');
    ended.signedOut = true;
    throw ended;
  }
  let body = null;
  try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
  if (!res.ok || !body || body.ok === false) {
    // Switching a protection off needs a fresh second factor; see step-up.client.js.
    if (body && body.data && body.data.stepUp === true && typeof clpStepUp === 'function') {
      await clpStepUp();
      return call(path, options);
    }
    const failure = new Error((body && body.error) || ('the server could not do this (error ' + res.status + ')'));
    failure.data = body && body.data;
    throw failure;
  }
  return body;
}

/**
 * Runs `ask` every `interval` ms until it returns true: less and less often
 * while it fails, up to every 30 seconds, and not while the tab is hidden. An
 * ended session stops it. Returns a function that stops it too.
 */
function pollUntil(ask, interval, options) {
  let stopped = false;
  let failures = 0;
  async function tick() {
    if (stopped) return;
    if (document.hidden) {
      document.addEventListener('visibilitychange', tick, { once: true });
      return;
    }
    try {
      if (await ask()) stopped = true;
      failures = 0;
    } catch (error) {
      failures++;
      if (error.signedOut && !stopped) {
        stopped = true;
        if (options && options.onSignedOut) options.onSignedOut();
        else notify(error.message, 'error');
      }
    }
    if (!stopped) setTimeout(tick, Math.min(30000, interval * Math.pow(2, failures)));
  }
  if (options && options.now) tick();
  else setTimeout(tick, interval);
  return function () { stopped = true; };
}

function sendJson(path, body, method) {
  return call(path, {
    method: method || 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body === undefined ? {} : body),
  });
}

async function postWithReview(path, body, opts) {
  clearDialogError(opts.errorClass);
  busy(true);
  try {
    const reply = await sendJson(path, body);
    if (reply.html) {
      repaintView(CLP_ROOT.getElementById(opts.rootId), reply.html);
      opts.onState(reply.data);
    }
    if (opts.from) opts.from.close();
    if (reply.data && reply.data.review) opts.onReview(reply.data.review, reply.data.notice);
    else if (reply.data && reply.data.notice) notify(reply.data.notice, 'ok');
    return reply;
  } catch (error) {
    const open = CLP_ROOT.querySelector('dialog[open]');
    if (open) showDialogError(open, error.message, opts.errorClass);
    else notify(error.message, 'error');
    return null;
  } finally {
    busy(false);
  }
}

let clpBusyFocus = null;

function busy(on) {
  if (on && !clpBusyFocus) clpBusyFocus = CLP_ROOT.activeElement;
  CLP_ROOT.querySelectorAll('button, input[type="checkbox"]').forEach(function (el) {
    // The header's menus lead off the page, as its links do.
    if (el.id === 'clp-addons-button' || el.id === 'clp-account-button') return;
    if (on) {
      if (el.dataset.clpHeld === undefined) el.dataset.clpHeld = el.disabled ? '1' : '0';
      el.disabled = true;
    } else if (el.dataset.clpHeld !== undefined) {
      el.disabled = el.dataset.clpHeld === '1';
      delete el.dataset.clpHeld;
    }
  });
  document.body.style.cursor = on ? 'progress' : '';
  if (on) return;
  const focused = clpBusyFocus;
  clpBusyFocus = null;
  if (focused && focused.isConnected && !focused.disabled && focusLost()) focused.focus({ preventScroll: true });
}

function focusLost() {
  const active = CLP_ROOT.activeElement;
  return !active || active === document.body;
}

const clpActiveSections = {};

function clpResolveSection(shell, hash) {
  const clean = (hash || '').replace(/^#/, '');
  if (!clean) return '';
  const direct = shell.querySelector('[data-section-panel="' + clean.replace(/["\\]/g, '') + '"]');
  if (direct) return clean;
  const target = document.getElementById(clean);
  const panel = target && shell.contains(target) ? target.closest('[data-section-panel]') : null;
  return panel ? panel.dataset.sectionPanel : '';
}

function clpActivateSection(shell, tabId, pushHash) {
  const panels = Array.from(shell.querySelectorAll('[data-section-panel]'));
  const chosen = panels.some(function (panel) { return panel.dataset.sectionPanel === tabId; })
    ? tabId
    : (shell.dataset.defaultSection || (panels[0] && panels[0].dataset.sectionPanel) || '');
  if (!chosen) return;
  if (shell.dataset.sectionShell) clpActiveSections[shell.dataset.sectionShell] = chosen;
  const pick = shell.querySelector('.section-pick');
  shell.querySelectorAll('[data-section-tab]').forEach(function (link) {
    const on = link.dataset.sectionTab === chosen;
    if (on && pick) pick.firstChild.textContent = link.firstChild.textContent;
    link.classList.toggle('is-active', on);
    link.setAttribute('aria-selected', on ? 'true' : 'false');
    link.setAttribute('tabindex', on ? '0' : '-1');
  });
  panels.forEach(function (panel) {
    panel.hidden = panel.dataset.sectionPanel !== chosen;
  });
  if (pushHash && history.replaceState) history.replaceState(null, '', '#' + chosen);
  clpHoldSelectWidths(shell);
  shell.dispatchEvent(new CustomEvent('clp:section-change', { bubbles: true, detail: { shell: shell.dataset.sectionShell || '', section: chosen } }));
}

/** Opens or closes a phone's menu of sections. The focus does not stay in a closed one. */
function clpPickSection(open) {
  const pick = CLP_ROOT.querySelector('.section-pick');
  if (!pick || pick.getAttribute('aria-expanded') === String(open)) return;
  if (open && clpOpenMenu) clpOpenMenu(false);
  clpOpenMenu = open ? clpPickSection : null;
  if (!open && CLP_ROOT.activeElement?.closest('.section-nav')) pick.focus();
  pick.setAttribute('aria-expanded', String(open));
}
document.addEventListener('pointerdown', function (event) {
  if (!event.target.closest || !event.target.closest('.section-pick, .section-nav')) clpPickSection(false);
});
document.addEventListener('keydown', function (event) { if (event.key === 'Escape') clpPickSection(false); });
document.addEventListener('keyup', function (event) {
  if (event.key === 'Tab' && !CLP_ROOT.activeElement?.closest('.section-pick, .section-nav')) clpPickSection(false);
});

function initSectionShells(root) {
  const scope = root || CLP_ROOT;
  scope.querySelectorAll('[data-section-shell]').forEach(function (shell) {
    const key = shell.dataset.sectionShell || '';
    const fromHash = clpResolveSection(shell, location.hash);
    const chosen = fromHash || (key && clpActiveSections[key]) || shell.dataset.defaultSection || '';
    clpActivateSection(shell, chosen, false);
    if (!shell.dataset.sectionWired) {
      shell.dataset.sectionWired = '1';
      shell.addEventListener('click', function (event) {
        const pick = event.target.closest && event.target.closest('.section-pick');
        if (pick) return clpPickSection(pick.getAttribute('aria-expanded') === 'false');
        const link = event.target.closest && event.target.closest('[data-section-tab]');
        if (!link || !shell.contains(link)) return;
        event.preventDefault();
        clpActivateSection(shell, link.dataset.sectionTab, true);
        clpPickSection(false);
      });
      shell.addEventListener('keydown', function (event) {
        const link = event.target.closest && event.target.closest('[role="tab"][data-section-tab]');
        if (!link || !shell.contains(link)) return;
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        const tabs = Array.from(shell.querySelectorAll('[role="tab"][data-section-tab]'));
        const idx = tabs.indexOf(link);
        if (idx < 0) return;
        event.preventDefault();
        const nextIdx = event.key === 'Home' ? 0
          : event.key === 'End' ? tabs.length - 1
          : (idx + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) + tabs.length) % tabs.length;
        const nextTab = tabs[nextIdx];
        clpActivateSection(shell, nextTab.dataset.sectionTab, true);
        if (nextTab.focus) nextTab.focus();
      });
    }
    if (fromHash && location.hash && location.hash.slice(1) !== fromHash) {
      const target = document.getElementById(location.hash.slice(1));
      if (target && shell.contains(target)) target.scrollIntoView({ block: 'start' });
    }
  });
}

const flashTimers = new WeakMap();

/** Rings what the address points at, so a link to something already on screen shows what it meant. */
function flashTarget() {
  let target = null;
  try { target = CLP_ROOT.getElementById(decodeURIComponent(location.hash.slice(1))); } catch (error) {}
  if (!target || target.matches('[data-section-panel]')) return;
  target.classList.remove('is-flashed');
  void target.offsetWidth;
  target.classList.add('is-flashed');
  clearTimeout(flashTimers.get(target));
  flashTimers.set(target, setTimeout(function () { target.classList.remove('is-flashed'); }, 2400));
}

window.addEventListener('hashchange', function () { initSectionShells(CLP_ROOT); flashTarget(); });
// Turning the phone can bring the wide layout, which has no menu.
window.matchMedia('(max-width: 760px)').addEventListener('change', function () { clpPickSection(false); });
document.addEventListener('click', function (event) {
  const link = event.target.closest && event.target.closest('a[href^="#"]');
  // Following a link to the address already open fires no hashchange.
  if (link && !event.defaultPrevented && link.getAttribute('href') === location.hash) { initSectionShells(CLP_ROOT); flashTarget(); }
});
initSectionShells(CLP_ROOT);

function repaintView(holder, html) {
  // First, as it gives a focus in the menu back to its button, which is there again afterwards.
  clpPickSection(false);
  const active = clpBusyFocus || CLP_ROOT.activeElement;
  const focusId = active && holder.contains(active) ? active.id : '';
  const disclosures = new Map();
  holder.querySelectorAll('details[id]').forEach(function (details) {
    disclosures.set(details.id, details.open);
  });
  const ticked = new Set();
  holder.querySelectorAll('tr[data-domain] .site-checkbox:checked').forEach(function (box) {
    ticked.add(box.closest('tr[data-domain]').dataset.domain);
  });
  const kept = new Map();
  holder.querySelectorAll('[data-keep][id]').forEach(function (control) { kept.set(control.id, control.value); });
  holder.querySelectorAll('dialog[open]').forEach(function (dialog) { dialog.close(); });
  const scrollY = window.scrollY;
  holder.innerHTML = html;
  initSectionShells(holder);
  holder.querySelectorAll('details[id]').forEach(function (details) {
    if (disclosures.has(details.id)) details.open = disclosures.get(details.id);
  });
  holder.querySelectorAll('tr[data-domain] .site-checkbox').forEach(function (box) {
    if (ticked.has(box.closest('tr[data-domain]').dataset.domain) && !box.disabled) box.checked = true;
  });
  kept.forEach(function (value, id) {
    const control = CLP_ROOT.getElementById(id);
    if (control && holder.contains(control)) control.value = value;
  });
  clpHoldSelectWidths(holder);
  if (typeof filterFleet === 'function') filterFleet();
  const focused = focusId && CLP_ROOT.getElementById(focusId);
  if (focused) focused.focus({ preventScroll: true });
  // The buttons for picked rows go with the last of them, and the focus goes to the Select all that shows.
  if (active?.closest?.('.when-picked') && focusLost()) {
    holder.querySelectorAll('th input, .mobile-select-all').forEach(function (control) { control.focus({ preventScroll: true }); });
  }
  window.scrollTo(window.scrollX, scrollY);
}

CLP_ROOT.addEventListener('mouseover', function (event) {
  const cell = event.target.closest && event.target.closest('.fleet-table td.site-cell, .line-table td');
  if (!cell || cell.title) return;
  const cut = [cell].concat(Array.prototype.slice.call(cell.children)).some(function (node) { return node.scrollWidth > node.clientWidth; });
  if (cut) cell.title = cell.innerText.trim().split('\n').join(' · ');
});

// Feedback in the page rather than in a modal the browser owns: an addon that
// reports a failed toggle with alert() loses the row it was talking about.
//
// Messages stack, up to three, the newest nearest the edge they come in from,
// and one already showing is replaced rather than repeated. The holder is a
// popover, so it is drawn in the top layer and no dialog, menu or header covers
// it. It keeps out of the pointer's way: a switch near the top right is where a
// toast would land on a desktop, so when the pointer, or the last tap, is in
// the corner a new stack would start in, it starts at the other end of the
// screen instead. Hovering a message holds them all until the pointer leaves.
const CLP_TOAST_LIMIT = 3;
const CLP_TOAST_MS = 6000;
let clpPointerX = -1;
let clpPointerY = -1;
['pointermove', 'pointerdown'].forEach(function (type) {
  document.addEventListener(type, function (event) { clpPointerX = event.clientX; clpPointerY = event.clientY; },
    { passive: true, capture: true });
});

function toastEdge() {
  const phone = window.matchMedia('(max-width: 940px)').matches;
  const edge = phone ? 'bottom' : 'top';
  if (clpPointerX < 0) return edge;
  const width = phone ? window.innerWidth : Math.min(440, window.innerWidth - 48) + 48;
  if (clpPointerX < window.innerWidth - width) return edge;
  const band = 260;
  const near = edge === 'top' ? clpPointerY < (phone ? 12 : 92) + band : clpPointerY > window.innerHeight - band;
  return near ? (edge === 'top' ? 'bottom' : 'top') : edge;
}

function holdToast(toast, ms) {
  toast.clpLeft = ms;
  toast.clpAt = Date.now();
  toast.clpTimer = setTimeout(function () { dropToast(toast); }, ms);
}

function dropToast(toast) {
  clearTimeout(toast.clpTimer);
  const holder = toast.parentNode;
  toast.remove();
  if (holder && !holder.children.length) hideToasts(holder);
}

// A caller that kept a message up lets go of it; it goes with the last hold.
function releaseToast(toast) {
  if (toast.clpHolds > 1) toast.clpHolds--;
  else dropToast(toast);
}

function hideToasts(holder) {
  // A holder that goes while the pointer is on it hears no mouseleave.
  holder.clpHovered = false;
  if (holder.hidePopover && holder.matches(':popover-open')) holder.hidePopover();
}

/** Whether a site's row shows, so a change to it needs no toast. A filter can hide it. */
function rowShown(domain) {
  const row = CLP_ROOT.querySelector('tr[data-domain="' + CSS.escape(domain) + '"]');
  return Boolean(row && !row.hidden);
}

/**
 * Says a message through the page's live regions. Emptied first and written a
 * moment later, so the same message twice in a row is read twice; messages
 * that arrive within that moment are read together, not one over the other.
 */
function announce(message, urgent) {
  const region = CLP_ROOT.getElementById(urgent ? 'clp-announce-alert' : 'clp-announce');
  if (!region) return;
  if (region.clpTimer) {
    clearTimeout(region.clpTimer);
    region.clpPending += ' ' + message;
  } else {
    region.clpPending = message;
    region.textContent = '';
  }
  region.clpTimer = setTimeout(function () {
    region.textContent = region.clpPending;
    region.clpTimer = 0;
  }, 100);
}

function notify(message, kind, link, stay) {
  const holder = CLP_ROOT.getElementById('clp-flash');
  if (!holder) {
    if (kind === 'error') alert(message);
    return;
  }
  if (!holder.dataset.wired) {
    holder.dataset.wired = '1';
    holder.addEventListener('mouseenter', function () {
      holder.clpHovered = true;
      Array.prototype.forEach.call(holder.children, function (toast) {
        if (!toast.clpTimer) return;
        clearTimeout(toast.clpTimer);
        toast.clpTimer = 0;
        toast.clpLeft -= Date.now() - toast.clpAt;
      });
    });
    holder.addEventListener('mouseleave', function () {
      holder.clpHovered = false;
      Array.prototype.forEach.call(holder.children, function (toast) {
        if (toast.clpLeft !== undefined && !toast.clpTimer) holdToast(toast, Math.max(toast.clpLeft, 1500));
      });
    });
  }
  // A message its callers keep up is shared by them: the same one again is
  // another hold on it, and it goes when the last lets it go (releaseToast).
  const kept = Array.prototype.find.call(holder.children, function (old) {
    return old.dataset.message === message && old.clpHolds > 0;
  });
  if (kept) {
    if (stay) kept.clpHolds++;
    return kept;
  }
  Array.prototype.slice.call(holder.children).forEach(function (old) {
    if (old.dataset.message === message) dropToast(old);
  });
  // Placed when a stack starts, so one already showing does not jump.
  if (!holder.children.length) holder.dataset.edge = toastEdge();

  const toast = document.createElement('div');
  toast.className = 'clp-toast ' + (kind === 'error' ? 'alert' : kind === 'warn' ? 'notice' : 'alert alert-ok');
  toast.dataset.message = message;
  toast.clpHolds = stay ? 1 : 0;
  toast.clpError = kind === 'error';
  const text = document.createElement('span');
  text.className = 'clp-flash-text';
  const at = link ? message.indexOf(link.text) : -1;
  if (at < 0) text.textContent = message;
  else {
    const anchor = document.createElement('a');
    anchor.href = link.href;
    anchor.textContent = link.text;
    text.append(message.slice(0, at), anchor, message.slice(at + link.text.length));
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'clp-flash-close';
  close.setAttribute('aria-label', 'Dismiss');
  close.textContent = '×';
  close.onclick = function () { dropToast(toast); };
  toast.append(text, close);
  holder.append(toast);
  announce(message, kind === 'error');
  // Over the limit, the oldest message that would leave anyway goes first,
  // then the oldest error; one its caller keeps up is never pushed out.
  while (holder.children.length > CLP_TOAST_LIMIT) {
    const older = Array.prototype.slice.call(holder.children, 0, -1);
    const out = older.find(function (old) { return !old.clpHolds && !old.clpError; })
      || older.find(function (old) { return !old.clpHolds; });
    if (!out) break;
    dropToast(out);
  }
  // Shown again even when it is open: the top layer is ordered by when each
  // element entered it, so a stack opened before a dialog would be under it.
  // Not while the keyboard is on a message's link or Dismiss: hiding the
  // stack would throw that focus away.
  if (holder.showPopover) {
    if (holder.matches(':popover-open') && !holder.contains(CLP_ROOT.activeElement)) holder.hidePopover();
    if (!holder.matches(':popover-open')) holder.showPopover();
  }
  // An error, or a message its caller keeps up, stays until it is dismissed;
  // one that arrives under the pointer waits for it to leave, as the rest do.
  if (kind !== 'error' && !stay) {
    if (holder.clpHovered) toast.clpLeft = CLP_TOAST_MS;
    else holdToast(toast, CLP_TOAST_MS);
  }
  return toast;
}

function placeRowMenu(menu) {
  const list = menu.querySelector('.actions');
  if (!list || !window.matchMedia('(min-width: 941px)').matches) return;
  const box = menu.querySelector('summary').getBoundingClientRect();
  list.style.right = Math.max(8, window.innerWidth - box.right) + 'px';
  list.style.top = '0px';
  const below = box.bottom + 6;
  list.style.top = (below + list.offsetHeight > window.innerHeight - 8 ? Math.max(8, box.top - 6 - list.offsetHeight) : below) + 'px';
  menu.dataset.placed = '';
}

// The filter menu of a fleet table is drawn over the page rather than inside its
// card, which clips what overflows it.
function placeFleetFilters() {
  const menu = CLP_ROOT.getElementById('fleet-show');
  if (!menu || !menu.open) return;
  const box = menu.querySelector('summary').getBoundingClientRect();
  const list = menu.querySelector('.fleet-show-menu');
  list.style.left = Math.max(8, Math.min(box.left, window.innerWidth - list.offsetWidth - 8)) + 'px';
  const room = window.innerHeight - 8 - (box.bottom + 4);
  const above = list.offsetHeight > room && box.top - 12 > room;
  list.style.top = above ? 'auto' : (box.bottom + 4) + 'px';
  list.style.bottom = above ? (window.innerHeight - box.top + 4) + 'px' : 'auto';
}
document.addEventListener('keydown', function (event) {
  const menu = CLP_ROOT.getElementById('fleet-show');
  if (event.key !== 'Escape' || !menu || !menu.open) return;
  menu.open = false;
  menu.querySelector('summary').focus();
});

// Whether a menu placed over the page may be open, so a scroll with none open costs nothing.
let menusOpen = false;

document.addEventListener('toggle', function (event) {
  const menu = event.target;
  if (menu.open) menusOpen = true;
  if (menu.id === 'fleet-show') return placeFleetFilters();
  if (!menu.classList || !menu.classList.contains('row-actions')) return;
  if (!menu.open) {
    delete menu.dataset.placed;
    return;
  }
  CLP_ROOT.querySelectorAll('details.row-actions[open]').forEach(function (other) { if (other !== menu) other.open = false; });
  placeRowMenu(menu);
}, true);
document.addEventListener('click', function (event) {
  CLP_ROOT.querySelectorAll('details.row-actions[open]').forEach(function (menu) {
    if (!menu.contains(event.target) || event.target.closest('.actions .btn')) menu.open = false;
  });
  const filters = CLP_ROOT.getElementById('fleet-show');
  if (filters && filters.open && event.composedPath().indexOf(filters) === -1) filters.open = false;
});
['scroll', 'resize'].forEach(function (type) {
  window.addEventListener(type, function () {
    if (!menusOpen) return;
    const open = CLP_ROOT.querySelectorAll('details.row-actions[open], #fleet-show[open]');
    menusOpen = open.length > 0;
    open.forEach(function (menu) { menu.id === 'fleet-show' ? placeFleetFilters() : placeRowMenu(menu); });
  }, { capture: true, passive: true });
});

// A message a caller keeps up stays: its work is still running.
function clearNotice() {
  const holder = CLP_ROOT.getElementById('clp-flash');
  if (!holder) return;
  Array.prototype.slice.call(holder.children).forEach(function (toast) { if (!toast.clpHolds) dropToast(toast); });
  if (!holder.children.length) hideToasts(holder);
}

function plural(count, word) {
  return count + ' ' + word + (count === 1 ? '' : 's');
}

function escHtml(value) {
  return String(value).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; });
}

function copyLiteral(text, label) {
  const what = label || text;
  if (!navigator.clipboard || !navigator.clipboard.writeText) return notify('Select ' + what + ' and copy it.', 'warn');
  navigator.clipboard.writeText(text).then(
    function () { notify(what + ' copied.', 'ok'); },
    function () { notify('Select ' + what + ' and copy it.', 'warn'); }
  );
}

/** Below the buttons, or at the end of a popup without any, so nothing in use moves. */
function showDialogError(dialog, message, className) {
  const cls = className || 'clp-dialog-error';
  clearDialogError(cls);
  const box = document.createElement('div');
  box.className = 'alert dialog-error ' + cls;
  box.setAttribute('role', 'alert');
  const actions = Array.from(dialog.querySelectorAll('.dialog-actions')).find(function (row) { return !row.closest('[hidden]'); });
  (actions || dialog.querySelector('form') || dialog).append(box);
  box.textContent = message;
  box.scrollIntoView({ block: 'nearest' });
}

function clearDialogError(className) {
  CLP_ROOT.querySelectorAll('.' + (className || 'clp-dialog-error')).forEach(function (box) { box.remove(); });
}

function openDialog(id, errorClass) {
  const dialog = CLP_ROOT.getElementById(id);
  clearDialogError(errorClass);
  if (!dialog.open) {
    dialog.showModal();
    // A form's first field has the focus, a review's Cancel; both start at the top.
    dialog.scrollTop = 0;
  }
  return dialog;
}

/** Copies the text of `source`, an element or its id, or selects it where the clipboard is out of reach. */
function copyText(source, what) {
  const block = typeof source === 'string' ? CLP_ROOT.getElementById(source) : source;
  if (!block) return;
  const select = function () {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(block);
    selection.removeAllRanges();
    selection.addRange(range);
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (e) {}
    notify(copied ? what + ' copied.' : what + ' selected. Copy it from there.', copied ? 'ok' : 'warn');
  };
  if (!navigator.clipboard || !navigator.clipboard.writeText) return select();
  navigator.clipboard.writeText(block.textContent || '').then(
    function () { notify(what + ' copied.', 'ok'); },
    select
  );
}

/**
 * The shared confirmation. Takes {title, text, details, confirmLabel, danger,
 * typed, onAccept} and resolves true only if the operator accepted. `typed` is
 * a word the operator must type before accepting, for what cannot be undone.
 * `onAccept` runs inside the accepting click, where opening a window is still
 * allowed. Every value is written with textContent, so a domain name stays a
 * domain name.
 */
function confirmAction(options) {
  const opts = options || {};
  const dialog = CLP_ROOT.getElementById('clp-confirm');
  if (!dialog || typeof dialog.showModal !== 'function') {
    const question = [opts.title, opts.text].concat(opts.details || []).filter(Boolean).join('\n\n');
    const agreed = opts.typed
      ? prompt(question + '\n\nType ' + opts.typed + ' to confirm.') === opts.typed
      : confirm(question);
    if (agreed && opts.onAccept) opts.onAccept();
    return Promise.resolve(agreed);
  }
  dialog.querySelector('#clp-confirm-title').textContent = opts.title || 'Are you sure?';
  dialog.querySelector('#clp-confirm-text').textContent = opts.text || '';
  const list = dialog.querySelector('#clp-confirm-details');
  list.textContent = '';
  (opts.details || []).forEach(function (item) {
    const entry = document.createElement('li');
    entry.textContent = item;
    list.appendChild(entry);
  });
  list.hidden = list.childElementCount === 0;
  const accept = dialog.querySelector('#clp-confirm-accept');
  accept.textContent = opts.confirmLabel || 'Continue';
  accept.className = opts.danger ? 'btn btn-danger' : 'btn btn-primary';
  const typedField = dialog.querySelector('#clp-confirm-typed-field');
  const typed = dialog.querySelector('#clp-confirm-typed');
  typedField.hidden = !opts.typed;
  typed.value = '';
  dialog.querySelector('#clp-confirm-typed-word').textContent = opts.typed || '';
  function syncTyped() { accept.disabled = Boolean(opts.typed) && typed.value.trim() !== opts.typed; }
  syncTyped();
  return new Promise(function (resolve) {
    function onClose() {
      dialog.removeEventListener('close', onClose);
      accept.removeEventListener('click', onAccept);
      typed.removeEventListener('input', syncTyped);
      typed.removeEventListener('keydown', onEnter);
      accept.disabled = false;
      resolve(dialog.returnValue === 'accept');
    }
    function onAccept() {
      if (accept.disabled) return;
      if (opts.onAccept) opts.onAccept();
      dialog.close('accept');
    }
    function onEnter(event) {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      onAccept();
    }
    dialog.addEventListener('close', onClose);
    accept.addEventListener('click', onAccept);
    typed.addEventListener('input', syncTyped);
    typed.addEventListener('keydown', onEnter);
    dialog.returnValue = '';
    dialog.showModal();
    if (opts.typed) typed.focus({ preventScroll: true });
  });
}

// A press on a modal dialog's backdrop targets the dialog itself, outside its
// box; it closes the dialog, as Escape does. A drag that started inside a field
// and ended outside does not close it.
let clpDialogDown = null;
CLP_ROOT.addEventListener('mousedown', function (event) {
  const dialog = event.target;
  if (!(dialog instanceof HTMLDialogElement) || !dialog.open) { clpDialogDown = null; return; }
  const rect = dialog.getBoundingClientRect();
  const inside = event.clientX >= rect.left && event.clientX <= rect.right
    && event.clientY >= rect.top && event.clientY <= rect.bottom;
  clpDialogDown = inside ? null : dialog;
});
CLP_ROOT.addEventListener('click', function (event) {
  const dialog = event.target;
  if (!(dialog instanceof HTMLDialogElement) || !dialog.open) return;
  if (clpDialogDown !== dialog) { clpDialogDown = null; return; }
  clpDialogDown = null;
  const rect = dialog.getBoundingClientRect();
  const inside = event.clientX >= rect.left && event.clientX <= rect.right
    && event.clientY >= rect.top && event.clientY <= rect.bottom;
  if (!inside) dialog.close();
});

// A strip wider than its container scrolls; keep the tab the page is on and the
// tab the keyboard has reached in view. 'nearest' scrolls the strip, not the page.
(function () {
  const strip = CLP_ROOT.querySelector('.clp-addon-tabs');
  if (!strip) return;
  function reveal(el) {
    if (el && strip.scrollWidth > strip.clientWidth) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  reveal(strip.querySelector('[aria-current="page"]'));
  strip.addEventListener('focusin', function (event) { reveal(event.target); });
})();

// Selects drawn like the menus are held at their widest option; see
// select-width.client.js, which lib/app-ui.ts puts ahead of this script.
clpHoldSelectWidths(CLP_ROOT);
