var box = document.getElementById("clp-passkey");
if (box && keysUsable()) {
  box.hidden = false;
  var submit = box.parentElement.querySelector('form [type="submit"]');
  var row = submit && submit.closest(".row");
  if (row) {
    row.classList.add("clp-passkey-row");
    row.append(box);
  }
  var button = box.querySelector("button");
  var alertBox = document.getElementById("clp-passkey-error");
  var show = function (message) {
    alertBox.textContent = message;
    alertBox.hidden = !message;
  };
  var publicKey = function (options) {
    return { challenge: fromB64(options.challenge), userVerification: "required", timeout: 120000 };
  };
  // The challenge's id is in a cookie every tab shares, so requests go one at
  // a time and a stamp tells a tab that another has asked since.
  var stamp = "";
  var asking = Promise.resolve();
  // Without storage there is no telling, so it asks again.
  var askedElsewhere = function () {
    try { return localStorage.getItem("clp-passkey-asked") !== stamp; } catch (error) { return true; }
  };
  var ask = function () {
    asking = asking.catch(function () {}).then(function () {
      stamp = Date.now() + ":" + Math.random();
      try { localStorage.setItem("clp-passkey-asked", stamp); } catch (error) { /* Storage is off; sign-in works without it. */ }
      return postJson("ADDON_URL/login/options");
    });
    return asking;
  };
  var signIn = function (credential) {
    var response = credential.response;
    return postJson("ADDON_URL/login/verify", {
      id: credential.id,
      response: {
        clientDataJSON: toB64(response.clientDataJSON),
        authenticatorData: toB64(response.authenticatorData),
        signature: toB64(response.signature),
        userHandle: response.userHandle ? toB64(response.userHandle) : null,
      },
    }).then(function (reply) {
      // The token is single-use, so /autologin must never be the page's own
      // address: a reload, or Chrome's "Desktop site" toggle, which reloads
      // the URL before redirects, would spend it again.
      return fetch(reply.redirect, { credentials: "same-origin" }).then(function (res) {
        if (res.ok) return location.replace(res.url);
        // CloudPanel's refusal is {"message": …} rather than our {"error": …}.
        return res.json().catch(function () { return null; }).then(function (refusal) {
          throw new Error((refusal && refusal.message) || "Sign-in failed.");
        });
      });
    });
  };
  var failed = function (error) {
    button.disabled = false;
    show(keyError(error, "Sign-in failed."));
    offer();
  };

  // The browser lists the passkey under User Name, beside saved passwords. It
  // waits there quietly: only what follows a choice can show an error.
  var name = document.querySelector('form input[name="userName"]');
  var waiting = null;
  var offer = function () {};
  var withdraw = function () {
    if (waiting) waiting.abort();
    waiting = null;
  };
  if (name && window.PublicKeyCredential.isConditionalMediationAvailable) {
    PublicKeyCredential.isConditionalMediationAvailable().then(function (available) {
      if (!available) return;
      name.setAttribute("autocomplete", "username webauthn");
      offer = function () {
        withdraw();
        if (button.disabled) return;
        // Another window may be signing in; without a stamp, this one offers once it has focus.
        if (!document.hasFocus()) {
          stamp = "";
          return;
        }
        var request = waiting = new AbortController();
        ask().then(function (options) {
          if (request.signal.aborted) return null;
          return navigator.credentials.get({ mediation: "conditional", signal: request.signal, publicKey: publicKey(options) });
        }).then(function (credential) {
          if (!credential || request.signal.aborted) return;
          button.disabled = true;
          show("");
          return signIn(credential).catch(failed);
        }, function () {
          // Refused or cancelled in the browser: offered again at the next renewal.
          if (!request.signal.aborted) stamp = "";
        });
      };
      offer();
      // Renewed before root's five minutes are up, and once back from a window that asked for its
      // own. Never without focus: another window, or the browser's passkey prompt, may have it.
      var renew = function (back) {
        if (!document.hasFocus()) return;
        if (!stamp || parseInt(stamp, 10) < Date.now() - 240000 || (back && askedElsewhere())) offer();
      };
      setInterval(function () { renew(false); }, 30000);
      // A moment later, so a passkey just confirmed in that prompt is taken first.
      window.addEventListener("focus", function () { setTimeout(function () { renew(true); }, 500); });
    }).catch(function () {});
  }

  button.addEventListener("click", function () {
    withdraw();
    button.disabled = true;
    show("");
    ask().then(function (options) {
      return navigator.credentials.get({ publicKey: publicKey(options) });
    }).then(signIn).catch(failed);
  });
}
