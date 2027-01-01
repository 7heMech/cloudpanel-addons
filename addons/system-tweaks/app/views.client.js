async function post(path, body) {
  return call(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
}

// One change at a time: a second one started while the first runs would answer
// with the page as it stood before the first landed, repaint over it and put the
// first one's controls back as if it had stopped.
let stQueue = Promise.resolve();

function exclusive(task) {
  const next = stQueue.then(task, task);
  stQueue = next.catch(function () {});
  return next;
}

// `done` is a toast, for what the page does not show by itself; `said`, or "Saved.", is only read out.
function change(control, path, body, progress, done, said) {
  if (control !== stRebootPending.control) flushRebootTime();
  return exclusive(async function () {
    clearNotice();
    clearDialogError();
    hold(true);
    const finish = working(control, progress);
    try {
      const reply = await post(path, body);
      finish();
      hold(false);
      repaintView(CLP_ROOT.getElementById('clp-content'), reply.html);
      if (done) notify(done, 'ok');
      else announce(said || 'Saved.');
    } catch (error) {
      finish();
      if (control.type === 'checkbox') control.checked = !control.checked;
      if (control.dataset.current !== undefined) control.value = control.dataset.current;
      const mode = CLP_ROOT.getElementById('reboot-mode');
      if (mode && control.closest('.st-reboot-time')) {
        mode.value = mode.dataset.current;
        CLP_ROOT.getElementById('reboot-time').hidden = mode.value !== 'time';
      }
      hold(false);
      const dialog = control.closest('dialog[open]');
      if (dialog) showDialogError(dialog, error.message);
      else notify(error.message, 'error');
    }
  });
}

function setUpdates(input) {
  return change(input, '/api/updates', { [input.dataset.setting]: input.checked }, switchText(input));
}

function setUpdateSchedule(select) {
  return change(select, '/api/updates', { schedule: select.value }, 'Saving update schedule…');
}

function setSwitch(input, name) {
  return change(input, '/api/' + name, { enabled: input.checked }, switchText(input));
}

// Either way MySQL restarts, and the page waits for it to come back.
function setDatabaseLoopback(input) {
  return change(input, '/api/database-loopback', { enabled: input.checked },
    input.checked ? 'Binding MySQL to 127.0.0.1, which restarts it…' : 'Restarting MySQL on its own settings…', '',
    input.checked ? 'MySQL accepts connections from this server only.' : 'MySQL uses its own settings again.');
}

function setBackupCompression(control) {
  return change(control, '/api/backup-compression', {
    enabled: CLP_ROOT.querySelector('[data-setting="backup-compression"]').checked,
    level: Number(CLP_ROOT.getElementById('backup-level').value),
    threads: Number(CLP_ROOT.getElementById('backup-threads').value),
  }, 'Saving remote backup compression…', 'Saved. Applies to the next remote backup.');
}

// A change restarts the panel and waits for it to answer.
function setPanelPhp(select) {
  const label = select.options[select.selectedIndex].textContent;
  return change(select, '/api/panel-php', { php: select.value },
    'Switching the panel to ' + label + '…', 'The panel answers on ' + label + '.');
}

function setLoginJails(input) {
  return change(input, '/api/login-jails', { [input.dataset.setting]: input.checked }, switchText(input));
}

// One action on the server: every Hardening and Failed logins switch on, then
// root's lock, which the panel cannot take off again.
async function lockSettings(button) {
  const accepted = await confirmAction({
    title: 'Turn everything on and lock?',
    text: 'Every Hardening and Failed logins switch is turned on, then locked: from then on the panel can switch them on but never off.',
    details: [
      'MySQL is restarted to accept connections from this server only; apps on other machines lose access.',
      'SSH login guessing is blocked too: an SSH client that offers several wrong keys can be blocked for an hour.',
      'Account emails, once set up, are turned on too, except the ones about sign-ins and new versions.',
      "The panel's PHP is not changed. While locked it can only move to a newer version.",
      "Only root can undo it, with clp-addons unlock system-tweaks from a root shell or the panel's root terminal.",
    ],
    confirmLabel: 'Lock settings',
  });
  if (!accepted) return;
  return change(button, '/api/lock-settings', {}, 'Switching everything on, then locking…', 'Hardening and Failed logins are on and locked.');
}

function setAccountMail(input) {
  return change(input, '/api/account-mail', { [input.dataset.setting]: input.checked }, switchText(input));
}

function setAccountMailSender(event) {
  event.preventDefault();
  const form = event.target;
  return change(form.querySelector('button[type="submit"]'), '/api/account-mail-sender',
    { from: form.elements.from.value, profileId: form.elements.profileId.value || null },
    'Sending the test, which can take half a minute…', 'The test was accepted. Look for it in your inbox.');
}

function installFail2ban(button) {
  return change(button, '/api/install-fail2ban', {}, 'Installing fail2ban…', 'fail2ban is installed.');
}

function unban(button) {
  const ip = button.dataset.ip;
  return change(button, '/api/unban', { jail: button.dataset.jail, ip: ip }, 'Unblocking ' + ip + '…', '', ip + ' is unblocked.');
}

function installUpdates(button) {
  return change(button, '/api/install-updates', {}, 'Installing unattended-upgrades…', 'unattended-upgrades is installed.');
}

// A time field reports every digit typed as a change, so a time is saved once
// it is left or after a pause, with the value it had then: a repaint by
// another change in between would otherwise put the old time back first.
let stRebootPending = { timer: 0, control: null, value: '' };

function flushRebootTime() {
  const pending = stRebootPending;
  if (!pending.timer) return;
  clearTimeout(pending.timer);
  stRebootPending = { timer: 0, control: null, value: '' };
  change(pending.control, '/api/updates', { rebootTime: pending.value }, 'Saving the reboot time…');
}

function setRebootTime(control) {
  const time = CLP_ROOT.getElementById('reboot-time');
  const at = CLP_ROOT.getElementById('reboot-mode').value === 'time';
  time.hidden = !at;
  clearTimeout(stRebootPending.timer);
  stRebootPending = { timer: 0, control: null, value: '' };
  if (!at) return change(control, '/api/updates', { rebootTime: 'now' }, 'Saving the reboot time…');
  if (!time.value) return;
  if (control !== time) time.focus();
  stRebootPending = { timer: setTimeout(flushRebootTime, 1500), control: time, value: time.value };
}
