function toggleNote(button) {
  const row = button.closest('.tweak-row');
  const open = row.classList.toggle('is-open');
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
}

// The line a switch or button that starts slow work says while it runs, under
// its option, its row's note, a popup's button, or the fold, install block or
// card header it sits in. Past a moment it also says, in a message kept up
// while the work runs, that other settings wait. Returns what to call when the
// work ends.
function working(control, text) {
  const option = control.closest('.st-option');
  const row = option || control.closest('.tweak-row');
  const line = document.createElement('p');
  line.className = 'st-status st-working';
  line.setAttribute('role', 'status');
  line.innerHTML = '<span class="badge">Working</span> ';
  line.append(text);
  const after = option ? option.lastElementChild
    : row ? row.querySelector('.tweak-note') : control.closest('.st-fold, .st-install, .card-header, .dialog-actions > .btn');
  if (after) after.after(line);
  let warned = null;
  function wait() { warned = notify(text + ' Other settings wait until it finishes.', 'warn', null, true); }
  // A popup covers the other settings and has the line in view, until somebody closes it.
  const popup = control.closest('dialog');
  if (popup) popup.addEventListener('close', wait);
  const page = popup ? 0 : setTimeout(wait, 600);
  return function () {
    clearTimeout(page);
    if (popup) popup.removeEventListener('close', wait);
    line.remove();
    if (warned) releaseToast(warned);
  };
}

// busy() covers buttons and switches; tweak cards also have selects and time/number inputs.
function hold(on) {
  busy(on);
  CLP_ROOT.querySelectorAll('#clp-content select, #clp-content input:not([type="checkbox"])').forEach(function (el) {
    if (on) {
      if (el.dataset.stHeld === undefined) el.dataset.stHeld = el.disabled ? '1' : '0';
      el.disabled = true;
    } else if (el.dataset.stHeld !== undefined) {
      el.disabled = el.dataset.stHeld === '1';
      delete el.dataset.stHeld;
    }
  });
}

function switchText(input) {
  const label = input.id && CLP_ROOT.querySelector('label[for="' + input.id + '"]');
  const name = label ? label.textContent : input.getAttribute('aria-label');
  return (input.checked ? 'Switching on ' : 'Switching off ') + name + '…';
}
