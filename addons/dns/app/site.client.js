// Client interactions for the site-scoped DNS tab (both embedded in a shadow
// root and standalone ?embed=0). Every DOM query runs against CLP_ROOT.

async function dnsSiteSync(domain, button) {
  if (button) button.disabled = true;
  try {
    const res = await call("/api/site/sync", { method: "POST", body: { domain } });
    if (!res.ok) {
      notify(res.error || "DNS sync failed.", "error");
      return;
    }
    if (res.html) repaintView(res.html);
    notify(res.notice || "DNS synced.", "ok");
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
    const res = await call("/api/site/retry-ssl", { method: "POST", body: { domain } });
    if (!res.ok) {
      notify(res.error || "Let's Encrypt request failed.", "error");
      return;
    }
    if (res.html) repaintView(res.html);
    notify(res.notice || "Let's Encrypt certificate installed.", "ok");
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
    const res = await call("/api/site/txt", { method: "POST", body: { domain, name, content } });
    if (!res.ok) {
      notify(res.error || "Could not add verification TXT record.", "error");
      return;
    }
    if (res.html) repaintView(res.html);
    notify(res.notice || "Verification TXT record added.", "ok");
  } finally {
    if (submit) submit.disabled = false;
  }
}

async function dnsSiteDeleteTxt(domain, id, name, button) {
  const confirmed = await askConfirm({
    title: "Remove verification TXT record?",
    text: "Remove this verification TXT record from " + name + "?",
    confirmLabel: "Remove",
    danger: true,
  });
  if (!confirmed) return;
  if (button) button.disabled = true;
  try {
    const res = await call("/api/site/txt", { method: "DELETE", body: { domain, id } });
    if (!res.ok) {
      notify(res.error || "Could not remove verification TXT record.", "error");
      return;
    }
    if (res.html) repaintView(res.html);
    notify(res.notice || "Verification TXT record removed.", "ok");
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
