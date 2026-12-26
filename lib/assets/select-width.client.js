// Plain ES5: joined to the addons' page script and to Panel Tweaks' script on
// CloudPanel's own Sites page, so both keep one copy.
//
// With a mouse, a select's list is drawn like the menus (appearance:
// base-select), and a select drawn that way is as wide as its chosen option
// rather than its widest, so choosing one would move whatever sits beside it.
// Only a select as wide as its content changes: one given a width, such as a
// form's 100%, keeps it whatever is chosen and is left alone. The computed
// width says which without a layout. One as wide as its content gets its
// widest option's width as a minimum, which a native select has anyway, capped
// at the window less a margin so none can run off a narrow one (not at its
// container, which would be a loop in a container as wide as its contents).
// The width is the options' text measured on a canvas in the select's own
// font, plus its padding and border: no layout is forced, and a select not
// yet drawn (in a closed <details>) is held like any other. It is worked out
// again when its options or their labels change, when a web font arrives, and
// when a mouse comes or goes and the list is drawn the other way. Several
// selects are all read before any is written, so the browser works their
// styles out once, and selects with the same options share one measurement.
var clpSelectCanvas = null;
var clpSelectTexts = {};
var clpSelectRoots = [];
var clpSelectsWired = false;
var clpSelectWatch = null;

function clpSelectSizesToContent(select) {
  var map = select.computedStyleMap && select.computedStyleMap();
  return Boolean(map) && String(map.get("width")) === "auto";
}

function clpWidestLabel(font, labels) {
  var key = font + "\n" + labels.join("\n");
  if (clpSelectTexts[key] === undefined) {
    var widest = 0;
    clpSelectCanvas.font = font;
    for (var i = 0; i < labels.length; i++) widest = Math.max(widest, clpSelectCanvas.measureText(labels[i]).width);
    clpSelectTexts[key] = widest;
  }
  return clpSelectTexts[key];
}

// The width to hold the select at, "" to let it go, or null to leave it as it is.
function clpSelectWidth(select) {
  var style = getComputedStyle(select);
  if (style.appearance !== "base-select" || !clpSelectSizesToContent(select)) return "";
  if (!clpSelectCanvas) clpSelectCanvas = document.createElement("canvas").getContext("2d");
  if (!clpSelectCanvas) return null;
  var labels = [];
  for (var i = 0; i < select.options.length; i++) labels.push(select.options[i].label);
  var widest = clpWidestLabel(style.fontStyle + " " + style.fontWeight + " " + style.fontSize + " " + style.fontFamily, labels);
  if (style.boxSizing === "border-box") {
    widest += parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
      + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
  }
  return "min(" + Math.ceil(widest) + "px, 100vw - 32px)";
}

function clpHoldEachSelect(list) {
  var widths = [];
  for (var i = 0; i < list.length; i++) widths.push(clpSelectWidth(list[i]));
  for (var j = 0; j < list.length; j++) {
    if (widths[j] === null || (list[j].getAttribute("data-clp-width") || "") === widths[j]) continue;
    if (widths[j]) list[j].setAttribute("data-clp-width", widths[j]);
    else list[j].removeAttribute("data-clp-width");
    list[j].style.minWidth = widths[j];
  }
}

// Only the selects themselves are watched, for options added or changed and
// labels renamed, not the page around them.
function clpWatchSelect(select) {
  if (typeof MutationObserver !== "function") return;
  if (!clpSelectWatch) {
    clpSelectWatch = new MutationObserver(function (records) {
      var seen = [];
      for (var r = 0; r < records.length; r++) {
        var target = records[r].target;
        var element = target.nodeType === 1 ? target : target.parentNode;
        var select = element && element.closest ? element.closest("select") : null;
        if (select && seen.indexOf(select) === -1) seen.push(select);
      }
      clpHoldEachSelect(seen);
    });
  }
  select.setAttribute("data-clp-watched", "1");
  clpSelectWatch.observe(select, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["label"] });
}

// A root the page has replaced is let go, or its whole old content would stay in memory.
function clpDropGoneRoots() {
  clpSelectRoots = clpSelectRoots.filter(function (root) { return root.isConnected; });
}

function clpHoldAllSelects() {
  clpDropGoneRoots();
  var all = [];
  for (var r = 0; r < clpSelectRoots.length; r++) {
    all = all.concat(Array.prototype.slice.call(clpSelectRoots[r].querySelectorAll("select")));
  }
  clpHoldEachSelect(all);
}

function clpRemeasureSelects() {
  clpSelectTexts = {};
  clpHoldAllSelects();
}

// Holds and watches every select under root. A page that redraws part of
// itself calls this again for what it drew; a select added any other way is
// held when it is first reached.
function clpHoldSelectWidths(root) {
  if (typeof getComputedStyle !== "function" || !root || !root.querySelectorAll) return;
  var list = root.querySelectorAll("select");
  clpHoldEachSelect(list);
  for (var i = 0; i < list.length; i++) clpWatchSelect(list[i]);
  clpDropGoneRoots();
  if (root.isConnected && clpSelectRoots.indexOf(root) === -1) clpSelectRoots.push(root);
  if (!clpSelectsWired) {
    clpSelectsWired = true;
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener("loadingdone", clpRemeasureSelects);
    var mouse = window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)");
    if (mouse && mouse.addEventListener) mouse.addEventListener("change", clpHoldAllSelects);
    else if (mouse && mouse.addListener) mouse.addListener(clpHoldAllSelects);
    var reached = function (event) {
      var target = event.composedPath ? event.composedPath()[0] : event.target;
      if (target && target.tagName === "SELECT" && !target.getAttribute("data-clp-watched")) {
        clpHoldEachSelect([target]);
        clpWatchSelect(target);
      }
    };
    document.addEventListener("pointerdown", reached, true);
    document.addEventListener("focusin", reached, true);
  }
}
