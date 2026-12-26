// The panel's Update available button lives in a link item; it moves to the operator's last one.
(function () {
  // Gone once run, so the last item is the list's last child and gets no separator.
  if (document.currentScript) document.currentScript.remove();
  var start = document.querySelector(".footer .clp-tweaks-footer"), button = document.getElementById("update-available-button");
  var items = start ? start.parentNode.querySelectorAll(":scope > li") : [];
  var last = items[items.length - 1];
  if (button && last && last !== start) { last.appendChild(document.createTextNode(" ")); last.appendChild(button); }
})();
