// A phone's "Desktop site" lays the page out about 980px wide, inside the
// 1100px at which the Sites table becomes cards, though desktop mode asks for
// no cards. Only then is the page wider than the screen: a
// desktop window is at most its screen at any zoom, and a phone in its own mode
// is exactly as wide. Run before the table is parsed, so it is never drawn as
// cards first; the script below reads the same answer for its column set.
if (document.documentElement.clientWidth > screen.width) {
  document.documentElement.classList.add("clp-tweaks-desktop-site");
  document.querySelectorAll("style[data-clp-tweaks-narrow]").forEach(function (sheet) { sheet.media = "not all"; });
}
