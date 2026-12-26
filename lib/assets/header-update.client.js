(function() {
  if (window.__clpAddonsUpdateInit) return;
  window.__clpAddonsUpdateInit = true;

  function hide() {
    var notice = document.getElementById("clp-addons-update-notice");
    if (notice) notice.remove();
    var header = document.querySelector(".header");
    if (header) header.classList.remove("clp-addons-has-update");
  }

  function render(info) {
    if (!info || info.hasUpdate !== true || typeof info.latest !== "string") {
      hide();
      return;
    }
    var latest = info.latest.replace(/^v/, "");
    var header = document.querySelector(".header");
    var tools = header && header.querySelector(".navbar-right");
    if (!tools) return;
    var notice = document.getElementById("clp-addons-update-notice");
    if (!notice) {
      // A manager older than this block sends none, and restarts within seconds.
      if (!info.panel) return;
      if (!document.getElementById("clp-addons-update-style")) {
        // Last in the header, so its rules come after Panel Tweaks' own for the same row.
        var style = document.createElement("style");
        style.id = "clp-addons-update-style";
        style.textContent = info.panel.css;
        header.appendChild(style);
      }
      var holder = document.createElement("div");
      holder.innerHTML = info.panel.html;
      notice = holder.firstElementChild;
      tools.insertAdjacentElement("beforebegin", notice);
    }
    var urgent = info.urgent === true;
    notice.classList.toggle("is-urgent", urgent);
    notice.querySelector(".update-label").textContent = "Addons · v" + latest + (urgent ? " urgent" : " available");
    notice.querySelector(".clp-addon-update-badge").title = "clp-addons v" + latest + (urgent ? " urgent update" : " available");
    notice.querySelector(".clp-addon-changelog-link").href = "RELEASES_URL/tag/v" + encodeURIComponent(latest);
    header.classList.add("clp-addons-has-update");
  }

  var checking = false;
  var checkAgain = false;
  var checkedAt = 0;
  function check() {
    if (checking) {
      checkAgain = true;
      return;
    }
    checking = true;
    checkedAt = Date.now();
    fetch("STATUS_URL", {
      cache: "no-store",
      headers: { Accept: "application/json" }
    })
    .then(function(response) { return response.ok ? response.json() : null; })
    .then(function(body) {
      if (!body) checkedAt = 0;
      render(body && body.ok !== false ? body.data : null);
    })
    .catch(function() {
      checkedAt = 0;
      hide();
    })
    .finally(function() {
      checking = false;
      if (checkAgain) {
        checkAgain = false;
        check();
      }
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", check, { once: true });
  else check();
  window.addEventListener("pageshow", function(event) { if (event.persisted) check(); });
  window.addEventListener("focus", function() { if (Date.now() - checkedAt >= 60000) check(); });
})();
