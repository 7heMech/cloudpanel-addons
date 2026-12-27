(function () {
  if (!HTMLScriptElement.supports?.('speculationrules')) return;
  // A press asks for the link's page early. One that opens nothing here would
  // leave a copy for a later click, so the rules are put in anew, which drops it.
  let pressed = false, blank = false, opens = false;
  addEventListener('pointerdown', (event) => {
    const link = event.target.closest?.('a[href]');
    pressed = Boolean(link);
    blank = link?.target === '_blank';
    opens = false;
  }, true);
  addEventListener('click', (event) => {
    opens = !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !blank;
  });
  const released = () => {
    if (!pressed) return;
    pressed = false;
    setTimeout(() => {
      if (opens) return;
      for (const old of document.querySelectorAll('script[type="speculationrules"]')) {
        const rules = document.createElement('script');
        rules.type = 'speculationrules';
        rules.textContent = old.textContent;
        old.remove();
        // Put back at once they would count as the same rules, and the copy would stay.
        setTimeout(() => document.head.append(rules), 100);
      }
    }, 100);
  };
  for (const type of ['pointerup', 'pointercancel', 'dragend']) addEventListener(type, released, true);
})();
