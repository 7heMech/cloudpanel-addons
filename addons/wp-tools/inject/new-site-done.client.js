// The page a new WordPress site lands on: how its chosen plugins are getting
// on, the two-factor code to scan once that is on, and the sign-in for a
// password manager.
//
// The form's script left the job's id in this tab's session storage, with the
// two-factor secret root handed back for it. The job runs whether or not
// anyone watches, and WordPress Tools' own page lists what it did, so this only
// follows it and says how it ended. The secret stays in this tab: the job
// forgets it once it is in WordPress. Plain ES5, as on every page of the
// panel's, and everything it shows goes in as text.
(function () {
  var box = document.getElementById('clp-wp-plugins-status');
  if (!box) return;
  var url = box.getAttribute('data-url');
  var domain = box.getAttribute('data-domain');
  var alert = box.querySelector('.alert');
  var panel = box.querySelector('.clp-wp-sign-in');
  var manager = box.getAttribute('data-password-manager');
  var job = null;
  try {
    job = JSON.parse(sessionStorage.getItem('clp-addons-new-site-job') || 'null');
    // The site exists, so the choice on the form is spent.
    sessionStorage.removeItem('clp-addons-new-site-plugins');
  } catch (e) {}
  if (!job || !job.id || (domain && job.domain !== domain)) job = null;
  if (job) domain = job.domain;
  if (!job && !(manager && domain)) return;
  box.hidden = false;

  var STATUS = { activated: 'active', installed: 'installed, not activated', present: 'already installed' };
  var SVG = 'http://www.w3.org/2000/svg';

  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function show(kind, text, details) {
    alert.hidden = false;
    alert.className = 'alert alert-' + kind;
    alert.textContent = text;
    if (details && details.length) {
      var list = element('ul', 'clp-wp-plugins-outcome');
      details.forEach(function (line) { list.appendChild(element('li', '', line)); });
      alert.appendChild(list);
    }
    if (kind === 'warning' || kind === 'danger') {
      // WordPress Tools' page is an administrator's; a site manager is told who can look.
      if (!box.hasAttribute('data-admin')) {
        alert.appendChild(document.createTextNode(' Install them in WordPress, or ask an administrator, who can see what happened in WordPress Tools.'));
        return;
      }
      var link = element('a', 'alert-link', 'Open WordPress Tools');
      link.href = url + '/';
      alert.appendChild(link);
    }
  }

  // With four modules of white around it, as scanners expect, in either theme.
  function qrCode(rows) {
    var size = rows.length + 8;
    var svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('class', 'clp-wp-qr');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code for an authenticator app');
    svg.setAttribute('shape-rendering', 'crispEdges');
    var back = document.createElementNS(SVG, 'rect');
    back.setAttribute('width', size);
    back.setAttribute('height', size);
    back.setAttribute('fill', '#fff');
    svg.appendChild(back);
    var path = '';
    rows.forEach(function (row, y) {
      for (var x = 0; x < row.length; x++) if (row.charAt(x) === '1') path += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z';
    });
    var dark = document.createElementNS(SVG, 'path');
    dark.setAttribute('d', path);
    dark.setAttribute('fill', '#000');
    svg.appendChild(dark);
    return svg;
  }

  // Both the name and the www. one, matched by host so wp-admin fills as well.
  function bitwardenFile(totp) {
    var other = domain.indexOf('www.') === 0 ? domain.slice(4) : 'www.' + domain;
    return JSON.stringify({
      encrypted: false,
      folders: [],
      items: [{
        type: 1,
        name: domain + ' (WordPress)',
        favorite: false,
        notes: null,
        login: {
          uris: [{ match: 1, uri: 'https://' + domain + '/wp-login.php' }, { match: 1, uri: 'https://' + other + '/wp-login.php' }],
          username: box.getAttribute('data-wp-user'),
          password: box.getAttribute('data-wp-password'),
          totp: totp || null
        }
      }]
    }, null, 2);
  }

  function download(totp) {
    var button = element('button', 'btn btn-blue', 'Download for Bitwarden');
    button.type = 'button';
    button.addEventListener('click', function () {
      var link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bitwardenFile(totp)], { type: 'application/json' }));
      link.download = domain + '-bitwarden.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
    });
    return button;
  }

  // The sign-in for a password manager, and the code to scan once two-factor sign-in is on.
  var shownTwoFactor = false;
  window.addEventListener('pagehide', function () {
    if (!shownTwoFactor || !job) return;
    try {
      sessionStorage.setItem('clp-addons-new-site-job', JSON.stringify({ domain: job.domain, id: job.id, twoFactor: null }));
    } catch (e) {}
  });

  function signIn(twoFactor) {
    var bitwarden = manager === 'bitwarden' && box.getAttribute('data-wp-user') && box.getAttribute('data-wp-password');
    if (!twoFactor && !bitwarden) return;
    panel.textContent = '';
    var text = element('div', 'clp-wp-sign-in-text');
    if (twoFactor) {
      shownTwoFactor = true;
      panel.appendChild(qrCode(twoFactor.qr));
      text.appendChild(element('strong', '', 'Two-factor sign-in is on for ' + twoFactor.user));
      text.appendChild(element('p', '', 'Scan the code with an authenticator app, or enter this key in it:'));
      text.appendChild(element('code', 'clp-wp-totp-key', twoFactor.secret.replace(/(.{4})(?=.)/g, '$1 ')));
      text.appendChild(element('p', 'clp-wp-sign-in-note', 'Only this tab has the key: WordPress Tools keeps no copy. WP Login in CloudPanel signs in without a code.'));
    } else {
      text.appendChild(element('strong', '', 'Save the WordPress sign-in'));
    }
    if (bitwarden) {
      text.appendChild(download(twoFactor && twoFactor.uri));
      text.appendChild(element('p', 'clp-wp-sign-in-note', 'In Bitwarden, choose Import data, format Bitwarden (json), then delete the file: it holds the password' + (twoFactor ? ' and the key.' : '.')));
    }
    panel.appendChild(text);
    panel.hidden = false;
  }

  if (!job) { signIn(null); return; }

  function finished(view) {
    var result = view.result || { outcome: 'done', plugins: [] };
    if (view.state === 'failed') {
      show('danger', 'The plugins chosen for ' + domain + ' were not installed: ' + (view.error || view.step).replace(/\.?$/, '.'));
      signIn(null);
      return;
    }
    if (result.outcome !== 'done') {
      show('warning', 'No plugins were installed on ' + domain + ': WordPress Tools did not see the site being created.');
      signIn(null);
      return;
    }
    var failed = result.plugins.filter(function (plugin) { return plugin.status === 'failed'; });
    var lines = result.plugins.map(function (plugin) {
      return plugin.name + ': ' + (plugin.status === 'failed' ? 'failed, ' + plugin.error : STATUS[plugin.status]);
    });
    var twoFactorFailed = result.twoFactor && result.twoFactor.status === 'failed';
    if (twoFactorFailed) lines.push('Two-factor sign-in: failed, ' + result.twoFactor.error);
    if (!failed.length && !twoFactorFailed) show('success', 'Plugins installed on ' + domain + ':', lines);
    else if (!failed.length) show('warning', 'Two-factor sign-in could not be turned on for ' + domain + ':', lines);
    else show(failed.length === result.plugins.length ? 'danger' : 'warning',
      failed.length + ' of ' + result.plugins.length + ' plugins could not be installed on ' + domain + ':', lines);
    signIn(result.twoFactor && result.twoFactor.status === 'on' ? job.twoFactor : null);
  }

  var misses = 0;
  function poll() {
    // A request or body that stalls counts as a miss, as a failed one does.
    var abort = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (abort) abort.abort(); }, 10000);
    // The one status route a site manager reaches, and only for their own choice.
    fetch(url + '/api/new-site-status?job=' + encodeURIComponent(job.id), { credentials: 'same-origin', signal: abort ? abort.signal : undefined }).then(function (response) {
      return response.json();
    }).then(function (reply) {
      clearTimeout(timer);
      if (!reply.ok) throw new Error(reply.error);
      misses = 0;
      var view = reply.data.job;
      if (view.state === 'done' || view.state === 'failed') { finished(view); return; }
      var count = view.total ? ' (' + Math.min(view.completed + 1, view.total) + ' of ' + view.total + ': ' + view.site + ')' : '';
      show('info', 'Installing the plugins chosen for ' + domain + count + '…');
      setTimeout(poll, 2000);
    }).catch(function () {
      clearTimeout(timer);
      if (++misses < 5) { setTimeout(poll, 3000); return; }
      show('warning', 'WordPress Tools stopped answering while installing the plugins for ' + domain + '. It carries on in the background.'
        + (job.twoFactor ? ' If two-factor sign-in turns on before this page sees it, use WP Login in CloudPanel to sign in and reset it.' : ''));
      signIn(null);
    });
  }
  show('info', 'Installing the plugins chosen for ' + domain + '…');
  poll();
})();
