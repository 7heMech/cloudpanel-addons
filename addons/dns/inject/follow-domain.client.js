// Opens CloudPanel at its new custom domain once one is saved on Admin -> Settings.
//
// CloudPanel answers a save by reopening this page at the address it was sent
// from, and nothing answers there any more when that was the domain before. So
// this page sends the form itself and stays until the new domain opens.
// Written for CloudPanel's page: plain ES5, and no control of its own.
(function () {
  var box = document.querySelector('[data-clp-dns-custom-domain]');
  var form = box && box.closest('form');
  var input = form && form.querySelector('.input-group input');
  if (!input) return;
  var TRIES = 40;
  var status = document.createElement('div');
  status.className = 'form-text';
  status.setAttribute('role', 'status');
  box.parentNode.insertBefore(status, box.nextSibling);

  function say(before, domain, after) {
    var link = document.createElement('a');
    link.href = 'https://' + domain + '/admin/settings';
    link.textContent = domain;
    status.className = 'form-text';
    status.textContent = before;
    status.appendChild(link);
    status.appendChild(document.createTextNode(after));
  }

  function setBusy(on) {
    Array.prototype.forEach.call(form.querySelectorAll('[type="submit"]'), function (button) { button.disabled = on; });
  }

  /** What CloudPanel's page says went wrong; nothing for a redirect, its answer to a save. */
  function errorIn(response) {
    if (response.type === 'opaqueredirect') return '';
    return response.text().then(function (html) {
      var alerts = new DOMParser().parseFromString(html, 'text/html').querySelectorAll('.alert-container .alert-danger');
      return Array.prototype.map.call(alerts, function (alert) { return alert.textContent.trim(); }).join(' ');
    });
  }

  /** An image loads only from CloudPanel itself, over a certificate this browser trusts. */
  function opens(domain) {
    return new Promise(function (resolve) {
      var image = new Image();
      image.onload = function () { resolve(true); };
      image.onerror = function () { resolve(false); };
      setTimeout(resolve, 10000, false);
      image.src = 'https://' + domain + '/assets/images/favicon.svg?' + Date.now();
    });
  }

  function follow(domain, tries) {
    opens(domain).then(function (open) {
      if (open) return location.assign('https://' + domain + '/admin/settings');
      if (tries > 1) return setTimeout(follow, 3000, domain, tries - 1);
      say('', domain, ' does not open from here yet.');
      setBusy(false);
    });
  }

  form.addEventListener('submit', function (event) {
    var domain = input.value.trim().toLowerCase();
    if (domain === location.hostname || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return;
    event.preventDefault();
    var body = new FormData(form);
    say('CloudPanel is getting a certificate for ', domain, '.');
    setBusy(true);
    // An answer that got lost or never comes, as when Cloudflare stops waiting, says nothing about the save.
    Promise.race([
      fetch(form.action, { method: 'POST', body: body, credentials: 'same-origin', redirect: 'manual' }).then(errorIn).catch(function () { return ''; }),
      new Promise(function (resolve) { setTimeout(resolve, 120000, ''); }),
    ]).then(function (error) {
      if (!error) {
        say('Waiting for ', domain, ' to open.');
        return follow(domain, TRIES);
      }
      status.className = 'alert alert-danger clp-dns-cd-feedback';
      status.textContent = error;
      setBusy(false);
    });
  });
})();
