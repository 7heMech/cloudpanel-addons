// A scrolled strip can hide the tab the page is on and the tab the keyboard has
// reached, which are the two tabs an operator needs to see. Nothing else about
// the strip changes; "nearest" scrolls the strip only, never the page.
//
// This block sits ahead of the markup it reads, so it waits for the document
// rather than querying what the parser has not reached yet.
(function () {
  function start() {
    var strip = document.querySelector(".tab-container ul");
    if (!strip) return;
    function reveal(el) {
      if (el && strip.scrollWidth > strip.clientWidth) el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    reveal(strip.querySelector("li.active a"));
    strip.addEventListener("focusin", function (event) { reveal(event.target); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
