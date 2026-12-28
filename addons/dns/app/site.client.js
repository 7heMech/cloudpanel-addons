// Client interactions for the site-scoped DNS tab (both embedded in a shadow
// root and standalone ?embed=0). Every DOM query runs against CLP_ROOT.

function dnsSiteRequest(path, method, payload) {
  return call(path, {
    method: method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function dnsSiteRepaint(res) {
  const holder = CLP_ROOT.getElementById("clp-content");
  if (res.html && holder) repaintView(holder, res.html);
}

async function dnsSiteSync(domain, button) {
  if (button) button.disabled = true;
  try {
    const res = await dnsSiteRequest("/api/site/sync", "POST", { domain: domain });
    dnsSiteRepaint(res);
    notify(res.notice || "DNS synced.", "ok");
  } catch (err) {
    notify((err && err.message) || "DNS did not answer. Reload the page and try again.", "error");
  } finally {
    if (button) button.disabled = false;
  }
}

async function dnsSiteRetrySsl(domain, button) {
  if (button) {
    button.disabled = true;
    button.dataset.prevLabel = button.textContent || "";
    button.textContent = "Requesting certificate…";
  }
  try {
    const res = await dnsSiteRequest("/api/site/retry-ssl", "POST", { domain: domain });
    dnsSiteRepaint(res);
    notify(res.notice || "Let's Encrypt certificate installed.", "ok");
  } catch (err) {
    notify((err && err.message) || "DNS did not answer. Reload the page to see whether the certificate is there.", "error");
  } finally {
    if (button) {
      button.disabled = false;
      if (button.dataset.prevLabel) button.textContent = button.dataset.prevLabel;
    }
  }
}

async function dnsSiteAddTxt(event, domain) {
  event.preventDefault();
  const form = event.target;
  const nameInput = form.querySelector('[name="name"]');
  const contentInput = form.querySelector('[name="content"]');
  const submit = form.querySelector('button[type="submit"]');
  const name = nameInput ? nameInput.value.trim() : "";
  const content = contentInput ? contentInput.value.trim() : "";
  if (!content) {
    notify("Enter a TXT record value.", "error");
    return;
  }
  if (submit) submit.disabled = true;
  try {
    const res = await dnsSiteRequest("/api/site/txt", "POST", { domain: domain, name: name, content: content });
    dnsSiteRepaint(res);
    notify(res.notice || "Verification TXT record added.", "ok");
  } catch (err) {
    notify((err && err.message) || "Could not add verification TXT record.", "error");
  } finally {
    if (submit) submit.disabled = false;
  }
}

async function dnsSiteDeleteTxt(domain, id, name, button) {
  const confirmed = await confirmAction({
    title: "Remove verification TXT record?",
    text: "Remove this verification TXT record from " + name + "?",
    confirmLabel: "Remove",
    danger: true,
  });
  if (!confirmed) return;
  if (button) button.disabled = true;
  try {
    const res = await dnsSiteRequest("/api/site/txt", "DELETE", { domain: domain, id: id });
    dnsSiteRepaint(res);
    notify(res.notice || "Verification TXT record removed.", "ok");
  } catch (err) {
    notify((err && err.message) || "Could not remove verification TXT record.", "error");
  } finally {
    if (button) button.disabled = false;
  }
}

async function dnsSiteCopy(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    notify((label || "Value") + " copied.", "ok");
  } catch {
    notify("Could not copy to clipboard.", "warn");
  }
}
