// Client interactions for the site-scoped DNS tab (both embedded in a shadow
// root and standalone ?embed=0). Every DOM query runs against CLP_ROOT.

async function dnsSiteAction(path, method, payload, button, okFallback, errFallback, busyLabel) {
  const prev = button && busyLabel ? button.textContent || "" : "";
  if (button) {
    button.disabled = true;
    if (busyLabel) button.textContent = busyLabel;
  }
  try {
    const res = await sendJson(path, payload, method);
    const holder = CLP_ROOT.getElementById("clp-content");
    if (res.html && holder) repaintView(holder, res.html);
    notify(res.notice || okFallback, "ok");
  } catch (err) {
    notify((err && err.message) || errFallback, "error");
  } finally {
    if (button) {
      button.disabled = false;
      if (prev) button.textContent = prev;
    }
  }
}

function dnsSiteSync(domain, button) {
  return dnsSiteAction("/api/site/sync", "POST", { domain: domain }, button, "DNS synced.", "DNS sync failed.");
}

function dnsSiteRetrySsl(domain, button) {
  return dnsSiteAction("/api/site/retry-ssl", "POST", { domain: domain }, button,
    "Let's Encrypt certificate installed.", "Let's Encrypt request failed.", "Requesting certificate…");
}

function dnsSiteAddTxt(event, domain) {
  event.preventDefault();
  const form = event.target;
  const val = function (sel) { const el = form.querySelector(sel); return el ? el.value.trim() : ""; };
  const content = val('[name="content"]');
  if (!content) return notify("Enter a TXT record value.", "error");
  return dnsSiteAction("/api/site/txt", "POST", { domain: domain, name: val('[name="name"]'), content: content },
    form.querySelector('button[type="submit"]'), "Verification TXT record added.", "Could not add verification TXT record.");
}

async function dnsSiteDeleteTxt(domain, id, name, button) {
  const confirmed = await confirmAction({
    title: "Remove verification TXT record?",
    text: "Remove this verification TXT record from " + name + "?",
    confirmLabel: "Remove",
    danger: true,
  });
  if (confirmed) return dnsSiteAction("/api/site/txt", "DELETE", { domain: domain, id: id },
    button, "Verification TXT record removed.", "Could not remove verification TXT record.");
}

function dnsSiteCopy(text, label) {
  return copyLiteral(text, (label || "Value") + " copied.");
}
