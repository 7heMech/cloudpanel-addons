
// The window is opened inside the click, before anything is awaited: one
// opened after a fetch resolves is a popup the browser blocks. Agreeing to add
// a bypass is a click of its own, which opens the retry's window and passes it.
async function signIn(button, addBypass, opened, allowBasicAuth) {
  const domain = button.dataset.domain;
  const target = (addBypass || allowBasicAuth) ? opened : signInWindow(domain);
  clearNotice();
  busy(true);
  try {
    const reply = await call('/api/sign-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: domain, addBypass: addBypass === true, allowBasicAuth: allowBasicAuth === true }),
    });
    const maintenance = reply.data.maintenance || reply.data.basicAuth;
    if (maintenance) {
      if (target) target.close();
      busy(false);
      if (!maintenance.canBypass) {
        notify(maintenance.message, 'error');
        return;
      }
      confirmAction({
        title: reply.data.basicAuth ? 'Site protected by basic authentication' : 'Site in maintenance',
        text: maintenance.message,
        confirmLabel: 'Add IP and sign in',
        onAccept: function () { signIn(button, addBypass || !!reply.data.maintenance, signInWindow(domain), allowBasicAuth || !!reply.data.basicAuth); },
      });
      return;
    }
    if (target) await windowLoaded(target, domain);
    submitToken(target, reply.data);
    busy(false);
    notify('Signing in to ' + domain + ' in a new tab.', 'ok');
  } catch (error) {
    if (target) target.close();
    busy(false);
    notify(error.message, 'error');
  }
}

// The window opens on this addon's page for that one site, whose policy lets
// the token's form go there; this page refuses every form.
function signInWindow(domain) {
  return window.open(CLP_BASE + '/sign-in/' + encodeURIComponent(domain), '_blank');
}

// The form can only go into that page once it has replaced the window's
// initial blank document.
async function windowLoaded(target, domain) {
  const path = CLP_BASE + '/sign-in/' + encodeURIComponent(domain);
  for (let waited = 0; waited < 10000; waited += 50) {
    if (target.closed) throw new Error('The sign-in window was closed.');
    try {
      if (target.location.pathname === path && target.document.readyState === 'complete') return;
    } catch (error) {
      // A window that failed to load shows a page this one cannot read.
    }
    await new Promise(function (resolve) { setTimeout(resolve, 50); });
  }
  throw new Error('The sign-in window did not load.');
}

// Posted rather than put in the address bar: a single-use secret in a query
// string is still a secret in the site's access log and in the browser history.
function submitToken(target, data) {
  if (!target) throw new Error('Allow pop-ups for the panel to open WordPress.');
  const form = target.document.createElement('form');
  form.method = 'POST';
  form.action = data.url;
  const field = target.document.createElement('input');
  field.type = 'hidden';
  field.name = data.field;
  field.value = data.token;
  form.appendChild(field);
  target.document.body.appendChild(form);
  // Cut before WordPress loads: a page in that window could otherwise send
  // this panel tab somewhere else through window.opener.
  target.opener = null;
  form.submit();
}

// Each dashboard refresh gets a ticket so an older response cannot replace a newer one.
let dashboardAsked = 0;
// Authoritative defaults from the last successful save until a dashboard repaint catches up.
let savedDefaults = null;

function repaintDashboard(html, ticket) {
  if (!html || ticket !== dashboardAsked) return false;
  repaintView(CLP_ROOT.getElementById('wp-dashboard'), html);
  savedDefaults = null;
  if (defaultFound.length || defaultNote) paintDefaultResults();
  // Only a job the page has not shown yet unfolds; a repaint redraws the others in place.
  CLP_ROOT.querySelectorAll('.wp-job .job-progress[data-job]').forEach(function (progress) {
    if (!followedJobs.has(progress.dataset.job)) progress.closest('.wp-job').classList.add('is-new');
  });
  return true;
}

// Make a change, then repaint everything below the heading from the server's
// answer, so a row that failed or that the change did not reach shows as it is.
async function change(path, body, describe) {
  clearNotice();
  busy(true);
  // Any dashboard refresh already in flight predates this change.
  ++dashboardAsked;
  let reply;
  let failure = '';
  let html = '';
  let stale = '';
  try {
    reply = await call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  } catch (error) {
    failure = error.message;
  }
  if (!failure && reply && reply.data && reply.data.pluginDefaults) {
    savedDefaults = reply.data.pluginDefaults;
  }
  const ticket = ++dashboardAsked;
  try {
    html = (await call('/api/dashboard')).data.html;
  } catch (error) {
    if (ticket === dashboardAsked) stale = error.message;
  }
  busy(false);
  repaintDashboard(html, ticket);
  followJobs();
  if (failure) {
    notify(failure, 'error');
    return false;
  }
  // A job is shown where it was started; one the repaint missed still reports how it went.
  const job = reply.data && reply.data.job;
  if (job && !followedJobs.has(job.id)) {
    followedJobs.add(job.id);
    followJobStream(job.id, function (update) { paintJobProgress(update); markWorkingSite(update); }, jobFinished);
  }
  const done = describe(reply.data || {});
  if (done) notify(stale ? done.text + ' The page may be out of date: ' + stale : done.text, stale ? 'warn' : done.kind || 'ok');
  else if (stale) notify('Started, but the page may be out of date: ' + stale, 'warn');
  return true;
}

async function setAutomatic(input) {
  const enabled = input.checked;
  if (!await change('/api/varnish-settings', { enabled: enabled }, function () {
    return { text: enabled
      ? 'Automatic installation is on. Sites are checked every 15 minutes, or now with Check now.'
      : 'Automatic installation is off. Installed plugins are left as they are.' };
  })) input.checked = !enabled;
}

async function setWpCron(input) {
  const enabled = input.checked;
  if (!await change('/api/wp-cron-settings', { enabled: enabled }, function () {
    return { text: enabled
      ? 'WP-Cron moves to a cron job on each WordPress site over the next few minutes.'
      : 'WP-Cron goes back to running on visits; the cron jobs WordPress Tools added are removed over the next few minutes.' };
  })) input.checked = !enabled;
}

async function setDomainLink(input) {
  const signIn = input.checked;
  if (!await change('/api/domain-link', { signIn: signIn }, function () {
    return { text: signIn
      ? 'The domain on a WordPress site\'s pages now signs in to WordPress.'
      : 'The domain on a WordPress site\'s pages opens the site again, with WP Login beside it.' };
  })) input.checked = !signIn;
}

async function setNewSiteManagers(input) {
  const siteManagers = input.checked;
  if (!await change('/api/new-site-settings', { siteManagers: siteManagers }, function () {
    return { text: siteManagers
      ? 'Site managers now see the Plugins row on CloudPanel\'s New WordPress Site form, without uploads.'
      : 'Only administrators see the Plugins row on CloudPanel\'s New WordPress Site form now.' };
  })) input.checked = !siteManagers;
}

async function setNewSiteTwoFactor(input) {
  const twoFactor = input.checked;
  if (!await change('/api/new-site-settings', { twoFactor: twoFactor }, function () {
    return { text: twoFactor
      ? 'CloudPanel\'s New WordPress Site form now offers two-factor sign-in for the admin user.'
      : 'CloudPanel\'s New WordPress Site form no longer offers two-factor sign-in. Sites that have it keep it.' };
  })) input.checked = !twoFactor;
}

async function setPasswordManager(select) {
  const passwordManager = select.value;
  const before = select.querySelector('option[selected]');
  if (!await change('/api/new-site-settings', { passwordManager: passwordManager }, function () {
    return { text: passwordManager === 'bitwarden'
      ? 'The page a new WordPress site lands on now offers its sign-in for Bitwarden.'
      : 'The page a new WordPress site lands on no longer offers a password manager file.' };
  }) && before) select.value = before.value;
}

// --- the server's default plugins for new sites ------------------------------

const MAX_DEFAULTS = 20;
let defaultFound = [];
// What the list says instead of, or after, results: searching, no match or a failure.
let defaultNote = null;
let defaultTimer = null;
let defaultAsked = 0;
// Each save sends the whole list, so a second one waits for the first to repaint it.
let defaultSaving = false;

// As the page was last drawn, or from the last save until a dashboard repaint catches up.
function defaultAutomatic() {
  if (savedDefaults) return (savedDefaults.automatic || []).slice();
  const holder = CLP_ROOT.getElementById('wp-default-list');
  return holder ? (holder.dataset.automatic || '').split(' ').filter(Boolean) : [];
}

function defaultPlugins() {
  if (savedDefaults) {
    const automatic = savedDefaults.automatic || [];
    return (savedDefaults.server || []).map(function (plugin) {
      return {
        slug: plugin.slug,
        name: plugin.name,
        icon: plugin.icon,
        zip: plugin.zip,
        activate: Boolean(plugin.activate),
        automatic: automatic.indexOf(plugin.slug) !== -1,
      };
    });
  }
  return Array.prototype.map.call(CLP_ROOT.querySelectorAll('#wp-default-list > li[data-slug]'), function (row) {
    return { slug: row.dataset.slug, name: row.dataset.name, icon: row.dataset.icon, zip: row.dataset.zip, activate: row.hasAttribute('data-activate'), automatic: row.hasAttribute('data-automatic') };
  });
}

// A plugin automation now installs on every new site cannot be a default, so it goes with the next save.
async function saveDefaults(plugins, text) {
  const kept = plugins.filter(function (plugin) { return !plugin.automatic; }).map(function (plugin) {
    return { slug: plugin.slug, name: plugin.name, icon: plugin.icon, zip: plugin.zip, activate: plugin.activate };
  });
  defaultSaving = true;
  paintDefaultResults();
  let done = false;
  try {
    done = await change('/api/new-site-defaults', { plugins: kept }, function () { return { text: text }; });
  } finally {
    defaultSaving = false;
  }
  paintDefaultResults();
  return done;
}

async function setDefaultActivate(input) {
  const row = input.closest('li');
  if (defaultSaving) {
    input.checked = !input.checked;
    return;
  }
  const saved = await saveDefaults(defaultPlugins().map(function (plugin) {
    return plugin.slug === row.dataset.slug ? Object.assign({}, plugin, { activate: input.checked }) : plugin;
  }), input.checked ? row.dataset.name + ' is activated on new sites.' : row.dataset.name + ' is installed inactive on new sites.');
  // A repaint draws it from what was saved; without one, it goes back to what it was.
  if (!saved && input.isConnected) input.checked = !input.checked;
}

function removeDefault(button) {
  if (defaultSaving) return;
  const row = button.closest('li');
  saveDefaults(defaultPlugins().filter(function (plugin) { return plugin.slug !== row.dataset.slug; }),
    row.dataset.name + ' is no longer a default plugin.');
}

function addDefault(plugin) {
  if (defaultSaving) return;
  const plugins = defaultPlugins();
  if (plugins.filter(function (entry) { return !entry.automatic; }).length >= MAX_DEFAULTS) {
    notify('A new site takes at most ' + MAX_DEFAULTS + ' plugins.', 'error');
    return;
  }
  saveDefaults(plugins.concat([{ slug: plugin.slug, name: plugin.name, icon: plugin.icon, activate: true }]), plugin.name + ' is a default plugin now.').then(function () {
    // The Add that was pressed is gone; the search is where the next one starts. On a touch screen that would open the keyboard over the results.
    const search = CLP_ROOT.getElementById('wp-default-search');
    if (search && focusLost() && !window.matchMedia('(pointer: coarse)').matches) search.focus({ preventScroll: true });
  });
}

const MAX_ZIP_BYTES = 32 * 1024 * 1024;

// A zip of a plugin already uploaded here takes its place, keeping whether it is activated.
async function uploadDefault(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file || defaultSaving) return;
  if (!/\.zip$/i.test(file.name)) { notify(file.name + ' is not a .zip file.', 'error'); return; }
  if (file.size > MAX_ZIP_BYTES) { notify(file.name + ' is larger than 32 MB.', 'error'); return; }
  const button = input.closest('label');
  defaultSaving = true;
  button.classList.add('is-busy');
  paintDefaultResults();
  let plugin;
  try {
    plugin = (await call('/api/plugin-upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file })).data.upload;
  } catch (error) {
    notify(file.name + ': ' + error.message, 'error');
  }
  defaultSaving = false;
  button.classList.remove('is-busy');
  paintDefaultResults();
  if (!plugin) return;
  const plugins = defaultPlugins();
  const name = plugin.name + (plugin.version ? ' ' + plugin.version : '');
  const before = plugins.find(function (entry) { return entry.slug.toLowerCase() === plugin.slug.toLowerCase(); });
  const added = { slug: plugin.slug, name: name, zip: plugin.id, activate: before ? before.activate : true };
  let saved = false;
  if (before && !before.zip) notify(before.name + ' from WordPress.org is already a default plugin. Remove it first to use the zip.', 'error');
  else if (!before && plugins.filter(function (entry) { return !entry.automatic; }).length >= MAX_DEFAULTS) notify('A new site takes at most ' + MAX_DEFAULTS + ' plugins.', 'error');
  else {
    saved = await saveDefaults(before ? plugins.map(function (entry) { return entry === before ? added : entry; }) : plugins.concat([added]),
      before ? before.name + ' is replaced by ' + name + '.' : name + ' is a default plugin now.');
  }
  // One the list did not take expires on its own if this fails too.
  if (!saved) call('/api/plugin-discard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: plugin.id }) }).catch(function () {});
}

// The icon sits over a placeholder, which shows when a plugin has none or it fails to load.
function pluginIcon(url) {
  const holder = document.createElement('span');
  holder.className = 'wp-plugin-icon';
  if (url) {
    const image = document.createElement('img');
    image.alt = '';
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', function () { image.remove(); });
    image.src = url;
    holder.appendChild(image);
  }
  return holder;
}

function pluginInstalls(count) {
  if (!count) return '';
  if (count >= 1000000) return Math.floor(count / 1000000) + 'M+ installs';
  if (count >= 1000) return Math.floor(count / 1000) + 'k+ installs';
  return count + '+ installs';
}

function pluginResult(plugin, control) {
  const row = document.createElement('li');
  row.className = 'wp-plugin-result';
  const text = document.createElement('span');
  text.className = 'wp-plugin-text';
  text.title = plugin.summary ? plugin.name + '\n' + plugin.summary : plugin.name;
  const name = document.createElement('span');
  name.className = 'wp-plugin-title';
  name.textContent = plugin.name;
  const meta = document.createElement('span');
  meta.className = 'wp-plugin-meta';
  meta.textContent = [plugin.author ? 'by ' + plugin.author : '', pluginInstalls(plugin.activeInstalls)].filter(Boolean).join(' · ');
  text.append(name, meta);
  row.append(pluginIcon(plugin.icon), text, control);
  return row;
}

function paintDefaultResults() {
  const results = CLP_ROOT.getElementById('wp-default-results');
  const search = CLP_ROOT.getElementById('wp-default-search');
  if (!results || !search) return;
  const chosen = defaultPlugins().map(function (plugin) { return plugin.slug.toLowerCase(); });
  const automaticSlugs = defaultAutomatic();
  results.textContent = '';
  defaultFound.forEach(function (plugin) {
    const automatic = automaticSlugs.indexOf(plugin.slug) !== -1;
    const added = chosen.indexOf(plugin.slug) !== -1;
    let control;
    if (automatic || added) {
      control = document.createElement('span');
      control.className = 'wp-plugin-state' + (automatic ? '' : ' is-added');
      control.textContent = automatic ? 'Automatic' : 'Added';
      if (automatic) control.title = "Installed on every new site by WordPress Tools' automation";
    } else {
      control = document.createElement('button');
      control.type = 'button';
      control.className = 'btn';
      control.textContent = 'Add';
      control.setAttribute('aria-label', 'Add ' + plugin.name);
      control.disabled = defaultSaving;
      control.addEventListener('click', function () { addDefault(plugin); });
    }
    results.appendChild(pluginResult(plugin, control));
  });
  if (defaultNote) {
    const note = document.createElement('li');
    note.className = 'wp-plugin-status' + (defaultNote.error ? ' is-error' : '');
    note.textContent = defaultNote.text;
    results.appendChild(note);
  }
  results.hidden = !defaultFound.length && !defaultNote;
}

function findDefaultSoon() {
  clearTimeout(defaultTimer);
  defaultTimer = setTimeout(findDefault, 350);
}

async function findDefault() {
  const search = CLP_ROOT.getElementById('wp-default-search');
  const term = search ? search.value.trim() : '';
  const ticket = ++defaultAsked;
  if (term.length < 2) {
    defaultFound = [];
    defaultNote = null;
    paintDefaultResults();
    return;
  }
  if (!defaultFound.length) {
    defaultNote = { text: 'Searching WordPress.org…' };
    paintDefaultResults();
  }
  try {
    const reply = await call('/api/plugin-search?q=' + encodeURIComponent(term));
    if (ticket !== defaultAsked) return;
    defaultFound = reply.data.plugins;
    defaultNote = defaultFound.length ? null : { text: 'No WordPress.org plugin matches “' + term + '”.' };
  } catch (error) {
    if (ticket !== defaultAsked) return;
    defaultFound = [];
    defaultNote = { text: error.message, error: true };
  }
  if (defaultNote) announce(defaultNote.text, defaultNote.error);
  else announce(plural(defaultFound.length, 'plugin') + ' found.');
  paintDefaultResults();
}

function defaultSearchKey(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    clearTimeout(defaultTimer);
    findDefault();
  }
  if (event.key === 'Escape' && (defaultFound.length || defaultNote)) {
    event.preventDefault();
    ++defaultAsked;
    defaultFound = [];
    defaultNote = null;
    paintDefaultResults();
  }
}

function syncSummary(data) {
  let text = 'Checked ' + plural(data.checked, 'site') + '; ' + data.installed + ' installed or activated.';
  if (data.pending) text += ' ' + data.pending + ' still to check; check again to continue.';
  if (data.failed.length) text += ' ' + data.failed.length + ' failed; see the sites below.';
  return { text: text, kind: data.failed.length || data.pending ? 'warn' : 'ok' };
}

function followJobs() {
  followJobProgress(jobFinished, markWorkingSite);
}

function markWorkingSite(job) {
  CLP_ROOT.querySelectorAll('.wp-status[data-policy="' + job.policy + '"].is-working').forEach(function (cell) {
    cell.classList.remove('is-working');
  });
  // A job names no site until it has its turn; a job for one site is already known by it.
  const site = job.site || (job.domains.length === 1 ? job.domains[0] : '');
  const row = site && CLP_ROOT.querySelector('tr[data-domain="' + CSS.escape(site) + '"]');
  const cell = row && row.querySelector('.wp-status[data-policy="' + job.policy + '"]');
  if (cell) cell.classList.add('is-working');
}

const JOB_SUMMARIES = {
  'varnish-check': syncSummary,
  'varnish-install': function (data, job) {
    const domain = job.domains[0];
    if (data.installed) return { text: 'CLP Varnish Cache is active on ' + domain + '.' };
    return { text: data.failed.length ? data.failed[0] : 'Nothing was installed on ' + domain + '; see its status below.', kind: 'warn' };
  },
  'mainwp-check': mainwpSummary,
  'mainwp-cleanup': mainwpSummary,
  'mainwp-connect': function (data, job) {
    if (job.domains.length === 1) {
      const domain = job.domains[0];
      if (data.installed) return { text: 'MainWP Child is active on ' + domain + '. Add the site in your MainWP Dashboard now.' };
      if (data.connected) return { text: domain + ' is connected to MainWP.' };
      return { text: data.failed.length ? data.failed[0] : domain + ' is not connected yet; see its status below.', kind: 'warn' };
    }
    let text = plural(data.connected, 'site') + ' connected to MainWP of ' + job.domains.length + ' chosen.';
    if (data.pending) text += ' ' + data.pending + ' not reached; connect them again to continue.';
    if (data.failed.length) text += ' ' + data.failed.length + ' failed; see the sites below.';
    return { text: text, kind: data.failed.length || data.pending ? 'warn' : 'ok' };
  },
  'new-site-plugins': function (data, job) {
    const plugins = data.plugins || [];
    const failed = plugins.filter(function (plugin) { return plugin.status === 'failed'; });
    if (data.outcome === 'superseded') return { text: 'The plugins chosen for ' + job.domains[0] + ' were replaced by a later choice.' };
    if (data.outcome !== 'done') return { text: 'No site called ' + job.domains[0] + ' was created, so no plugins were installed.', kind: 'warn' };
    if (data.twoFactor && data.twoFactor.status === 'failed') {
      return { text: 'Two-factor sign-in could not be turned on for ' + job.domains[0] + '; see below.', kind: 'warn' };
    }
    if (failed.length) return { text: failed.length + ' of ' + plural(plugins.length, 'plugin') + ' could not be installed on ' + job.domains[0] + '; see below.', kind: 'warn' };
    return { text: plural(plugins.length, 'plugin') + ' installed on ' + job.domains[0] + '.' };
  },
};

// A finished job's progress folds away before the repaint drops it.
function foldJobLines(id) {
  const lines = Array.prototype.filter.call(CLP_ROOT.querySelectorAll('.wp-job'), function (line) {
    return line.querySelector('.job-progress[data-job="' + CSS.escape(id) + '"]');
  });
  lines.forEach(function (line) { line.classList.add('is-done'); });
  const still = !lines.length || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return new Promise(function (resolve) { setTimeout(resolve, still ? 0 : 300); });
}

async function jobFinished(job) {
  const ticket = ++dashboardAsked;
  const folded = foldJobLines(job.id);
  let stale = '';
  let html = '';
  try {
    html = (await call('/api/dashboard')).data.html;
  } catch (error) {
    if (ticket === dashboardAsked) stale = error.message;
  }
  await folded;
  repaintDashboard(html, ticket);
  followJobs();
  if (job.state !== 'done') {
    notify('The job failed: ' + (job.error || job.step), 'error');
    return;
  }
  const done = JOB_SUMMARIES[job.task](job.result || { checked: 0, installed: 0, connected: 0, removed: 0, pending: 0, failed: [] }, job);
  notify(stale ? done.text + ' The page may be out of date: ' + stale : done.text, stale ? 'warn' : done.kind || 'ok');
}

// The job's progress shows in the page; how it went comes when it ends.
function jobStarted() {
  announce('Started.');
  return null;
}

function checkSites() {
  change('/api/varnish-sync', {}, jobStarted);
}

async function installPlugin(button) {
  const domain = button.dataset.domain;
  const agreed = await confirmAction({
    title: button.textContent + ' CLP Varnish Cache on ' + domain + '?',
    text: 'CLP Varnish Cache is installed from WordPress.org if it is missing, then activated, as the site\'s own user.' +
      (button.hasAttribute('data-network') ? ' This site is a multisite network, so the plugin is network-activated for every site in it.' : ''),
    confirmLabel: button.textContent,
  });
  if (!agreed) return;
  change('/api/varnish-install', { domain: domain }, jobStarted);
}

async function removeHelpers() {
  const agreed = await confirmAction({
    title: 'Remove the sign-in helper?',
    text: 'It is deleted from every site that has it. The next sign-in puts it back.',
    confirmLabel: 'Remove',
  });
  if (!agreed) return;
  change('/api/remove', {}, function (data) {
    const failed = data.failed || [];
    let text = data.removed ? 'Removed from ' + plural(data.removed, 'site') + '.' : 'No site had the helper installed.';
    if (failed.length) text += ' Still in ' + failed.join('; ') + '.';
    return { text: text, kind: failed.length ? 'warn' : 'ok' };
  });
}

function confirmEnforcement(dashboard) {
  return confirmAction({
    title: 'Keep every site connected to MainWP?',
    text: 'Every WordPress site on this server is connected to ' + dashboard + ', including sites connected to another Dashboard, and kept that way. Site administrators can no longer see, deactivate or disconnect MainWP Child.',
    confirmLabel: 'Turn on',
  });
}

async function setMainwpAutomatic(input) {
  const enabled = input.checked;
  const picker = CLP_ROOT.getElementById('mainwp-dashboard');
  const local = picker && picker.value !== '@remote';
  if (enabled && local && !await confirmEnforcement(picker.value)) {
    input.checked = false;
    return;
  }
  if (!await change('/api/mainwp-settings', { enabled: enabled }, function () {
    return { text: enabled
      ? 'MainWP automation is on. Sites are checked every 15 minutes, or now with Check now.'
      : local
        ? 'MainWP automation is off. Connected sites stay connected, and MainWP Child shows in their Plugins again after the next check.'
        : 'MainWP automation is off. Connected sites stay connected.' };
  })) input.checked = !enabled;
}

async function setMainwpDashboard(select) {
  if (!select.value) return;
  const automatic = CLP_ROOT.getElementById('mainwp-automatic');
  const enabled = Boolean(automatic && automatic.checked);
  const remote = select.value === '@remote';
  if (enabled && !remote && !await confirmEnforcement(select.value)) {
    const current = select.querySelector('option[selected]');
    select.value = current ? current.value : '';
    return;
  }
  change('/api/mainwp-settings', remote ? { enabled: enabled, remote: true } : { enabled: enabled, dashboard: select.value }, function () {
    return { text: remote
      ? 'MainWP Child will be installed for a Dashboard on another server. Use Check now to see each site\'s MainWP Child.'
      : select.value + ' is the MainWP Dashboard. Use Check now to see which sites are connected to it.' };
  });
}

function mainwpSummary(data) {
  let text = 'Checked ' + plural(data.checked, 'site') + '; ' + (data.installed ? data.installed + ' installed, ' : '') +
    data.connected + ' connected, ' + data.removed + ' cleaned up.';
  if (data.pending) text += ' ' + data.pending + ' still to check; check again to continue.';
  if (data.failed.length) text += ' ' + data.failed.length + ' failed; see the sites below.';
  return { text: text, kind: data.failed.length || data.pending ? 'warn' : 'ok' };
}

function checkMainwp() {
  change('/api/mainwp-sync', {}, jobStarted);
}

async function connectMainwp(button) {
  const domain = button.dataset.domain;
  const remote = button.hasAttribute('data-remote');
  const agreed = await confirmAction(remote ? {
    title: button.textContent + ' MainWP Child on ' + domain + '?',
    text: 'MainWP Child is installed from WordPress.org if it is missing, and activated. Add the site in your MainWP Dashboard now, with the site\'s administrator login: MainWP Child turns itself off when no Dashboard connects within its connection timeout, 20 minutes unless changed in its settings.',
    confirmLabel: button.textContent,
  } : {
    title: button.textContent + ' ' + domain + ' to MainWP?',
    text: 'MainWP Child is installed from WordPress.org if it is missing, activated, and connected as the site\'s first administrator, replacing any connection to another Dashboard. The Dashboard can then manage the site.',
    confirmLabel: button.textContent,
  });
  if (!agreed) return;
  change('/api/mainwp-connect', { domains: [domain], confirm: true }, jobStarted);
}

async function connectMainwpSites(domains) {
  const agreed = await confirmAction({
    title: 'Connect ' + plural(domains.length, 'site') + ' to MainWP?',
    text: 'On each site, MainWP Child is installed from WordPress.org if it is missing, activated, and connected as the site\'s first administrator, replacing any connection to another Dashboard. Sites already connected here are left as they are.',
    confirmLabel: 'Connect',
  });
  if (!agreed) return;
  change('/api/mainwp-connect', { domains: domains, confirm: true }, jobStarted);
}

function connectMainwpSelected() {
  connectMainwpSites(selectedRows().map(function (row) { return row.dataset.domain; }));
}

function connectMainwpAll() {
  connectMainwpSites(siteRows().filter(function (row) {
    const box = row.querySelector('.site-checkbox');
    return box && !box.disabled;
  }).map(function (row) { return row.dataset.domain; }));
}

async function cleanupMainwp() {
  const agreed = await confirmAction({
    title: 'Turn off and clean up MainWP?',
    text: 'Automation stops. Connections WordPress Tools made are removed from the Dashboard, and Child plugins it installed are deleted. Connections and plugins you set up yourself stay.',
    confirmLabel: 'Turn off and clean up',
    danger: true,
  });
  if (!agreed) return;
  change('/api/mainwp-cleanup', { confirm: true }, jobStarted);
}

followJobs();
