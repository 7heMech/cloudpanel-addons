// Puts the uploaded logos into `.logo img` as the parser reaches them, before
// they are painted. The header's `#logo` gets them in the data attributes the
// panel's own theme switch reads, so that switch keeps working. The square mark
// is for the login pages and for a phone's header; either pair falls back to
// the other, and either theme to the other theme.
(function () {
  var L = LOGOS_JSON, html = document.documentElement, narrow = window.matchMedia("(max-width: 760px)");
  function pair(p) { return p[0] || p[1] ? [p[0] || p[1], p[1] || p[0]] : null; }
  var header = pair(L.header), mark = pair(L.mark);
  function brand(img) {
    var p = mark && (!img.id || narrow.matches || !header) ? mark : header;
    if (!p) return;
    img.classList.add("clp-tweaks-logo");
    if (img.id === "logo") { img.setAttribute("data-light-img-src", p[0]); img.setAttribute("data-dark-img-src", p[1]); }
    img.src = html.classList.contains("dark") ? p[1] : p[0];
  }
  function scan(all) {
    var imgs = document.querySelectorAll(".logo img");
    for (var i = 0; i < imgs.length; i++) if (all || !imgs[i].classList.contains("clp-tweaks-logo")) brand(imgs[i]);
  }
  var icons = document.querySelectorAll('link[rel~="icon"]:not([data-clp-tweaks])');
  if (document.querySelector('link[rel~="icon"][data-clp-tweaks]')) for (var i = 0; i < icons.length; i++) icons[i].remove();
  var observer = new MutationObserver(function () { scan(false); });
  observer.observe(html, { childList: true, subtree: true });
  document.addEventListener("DOMContentLoaded", function () { observer.disconnect(); scan(false); });
  if (narrow.addEventListener) narrow.addEventListener("change", function () { scan(true); });
})();
