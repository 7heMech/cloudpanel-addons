// Copies each column's heading onto its cells, for the narrow-screen cards in
// site-tables.css. It names rows while the page is still being parsed, once
// before each paint, so the labels are there by the time the cards are painted.
(function () {
  function name() {
    var rows = document.querySelectorAll(".site-content .card-table table.table:not(.table-sites) > tbody > tr");
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      var cells = row.cells;
      // Named already, and no cell has arrived since.
      if (row.clpNamedCells === cells.length) continue;
      var head = row.closest("table").tHead;
      if (!head || !head.rows.length) continue;
      for (var c = row.clpNamedCells || 0; c < cells.length; c++) {
        var th = head.rows[0].cells[c];
        if (th && !cells[c].hasAttribute("data-label")) cells[c].setAttribute("data-label", th.textContent.trim());
      }
      row.clpNamedCells = cells.length;
    }
  }
  var frame = null;
  var observer = new MutationObserver(function () {
    if (frame === null) frame = requestAnimationFrame(function () { frame = null; name(); });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("DOMContentLoaded", function () {
    observer.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
    name();
  });
})();
