// The second-factor prompt the root terminal and step-up share. `prefix` names
// its elements (lib/app-ui.ts secondFactorFormHtml); `post(step, body)` asks
// root for 'options' and then 'verify'. Resolves with what verify answered,
// and rejects when the prompt is cancelled. Needs keysUsable, keyError,
// fromB64 and toB64 from webauthn.client.js.
function clpVerifySecondFactor(prefix, post) {
  const part = suffix => document.getElementById(prefix + suffix);
  const overlay = part('');
  const form = part('-form');
  const code = part('-code');
  const key = part('-key');
  const cancel = part('-cancel');
  const errorText = part('-error');
  const modal = typeof overlay.showModal === 'function';
  // Cancel stays usable, so a passkey prompt with no key nearby can be left.
  const buttons = form.querySelectorAll('button:not(#' + prefix + '-cancel)');
  const boxes = form.querySelectorAll('i');
  // Digits only: a paste or autofill with spaces or over partial digits keeps its last six;
  // one more keystroke past six is ignored, as a six-character field would.
  let shown = '';
  const normalize = () => {
    const all = code.value.replace(/\D/g, '');
    const digits = all.length - shown.length > 1 ? all.slice(-6) : all.slice(0, 6);
    shown = digits;
    if (code.value !== digits) code.value = digits;
    boxes.forEach((box, at) => box.classList.toggle('on', at === Math.min(digits.length, 5)));
    return digits;
  };
  const clear = () => { code.value = ''; normalize(); };
  return new Promise((resolve, reject) => {
    let settled = false;
    let busy = false;
    let options = null;
    let pendingOptions = null;
    let passkeyRequest = null;
    let codeless = false;

    // Which factors root takes decides the layout, so the form waits for that answer, but not for long.
    const reveal = () => {
      if (settled || !form.hidden) return;
      form.hidden = false;
      if (modal && !overlay.open) overlay.showModal();
      (codeless && !key.hidden ? key : code).focus();
    };
    const detach = () => {
      code.oninput = null;
      code.onchange = null;
      form.onsubmit = event => event.preventDefault();
      key.onclick = null;
      cancel.onclick = null;
      if (modal) overlay.onclose = null;
      code.readOnly = false;
      for (const button of buttons) button.disabled = false;
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (passkeyRequest) passkeyRequest.abort();
      detach();
      if (modal) { if (overlay.open) overlay.close(); } else overlay.hidden = true;
      fn(value);
    };
    const fetchOptions = () => {
      const request = post('options').then(reply => {
        if (settled) return null;
        options = reply.data;
        key.hidden = !options.keys.length || !keysUsable();
        // Root says when no code would count, such as a trusted passkey and an authenticator set up too recently.
        codeless = options.code === false;
        form.classList.toggle('factor-passkey-only', codeless);
        if (codeless && key.hidden) errorText.textContent = 'Only a passkey can confirm this, and this browser cannot use one here.';
        else if (codeless) key.focus();
        reveal();
        return options;
      }).finally(() => {
        if (pendingOptions === request) pendingOptions = null;
      });
      pendingOptions = request;
      return request;
    };

    const submit = async useKey => {
      if (settled || busy) return;
      let digits = '';
      if (!useKey) {
        digits = normalize();
        if (!/^\d{6}$/.test(digits)) {
          errorText.textContent = 'Enter a six-digit authenticator code.';
          code.focus();
          return;
        }
      }
      busy = true;
      code.readOnly = true;
      for (const button of buttons) button.disabled = true;
      try {
        if (!options) options = await (pendingOptions || fetchOptions());
        if (settled || !options) return;
        const active = options;
        let proof = { challenge: active.challenge, code: digits };
        if (useKey) {
          if (!active.keys.length) throw new Error('No passkey is available for this account.');
          passkeyRequest = new AbortController();
          let credential;
          try {
            credential = await navigator.credentials.get({ signal: passkeyRequest.signal, publicKey: { challenge: fromB64(active.challenge), allowCredentials: active.keys.map(id => ({ type: 'public-key', id: fromB64(id) })), userVerification: 'required', timeout: 60000 } });
          } finally {
            passkeyRequest = null;
          }
          if (settled) return;
          proof = { challenge: active.challenge, id: credential.id, clientDataJSON: toB64(credential.response.clientDataJSON), authenticatorData: toB64(credential.response.authenticatorData), signature: toB64(credential.response.signature), userHandle: credential.response.userHandle ? toB64(credential.response.userHandle) : null };
        }
        options = null;
        const reply = await post('verify', proof);
        if (settled) return;
        finish(resolve, reply);
      } catch (error) {
        if (settled) return;
        errorText.textContent = keyError(error, 'Verification failed. Try again.');
        clear();
        code.readOnly = false;
        code.focus();
        // A fresh prompt now, not at the next try; root keeps the first one's opening, so retrying never restarts the wait.
        try { await fetchOptions(); } catch { options = null; }
      } finally {
        if (!settled) {
          busy = false;
          code.readOnly = false;
          for (const button of buttons) button.disabled = false;
          if (codeless) key.focus();
        }
      }
    };

    // Bind handlers before revealing the prompt so submitting or cancelling while options load never falls through.
    code.oninput = normalize;
    code.onchange = normalize;
    form.onsubmit = event => { event.preventDefault(); submit(false); };
    key.onclick = () => submit(true);
    cancel.onclick = () => finish(reject, new Error('Verification cancelled.'));
    // Escape, or a press on the backdrop, closes a modal prompt.
    if (modal) overlay.onclose = () => finish(reject, new Error('Verification cancelled.'));

    key.hidden = true;
    form.classList.remove('factor-passkey-only');
    clear();
    code.readOnly = false;
    errorText.textContent = '';
    cancel.disabled = false;
    for (const button of buttons) button.disabled = false;
    form.hidden = true;
    if (!modal) overlay.hidden = false;
    setTimeout(reveal, 1000);

    fetchOptions().catch(error => {
      if (settled || busy) return;
      finish(reject, error);
    });
  });
}
