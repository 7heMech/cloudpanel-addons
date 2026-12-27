(function () {
  if (!HTMLScriptElement.supports?.('speculationrules')) return;
  // A press asks for the link's page early. One that opens nothing here would
  // leave a copy for a later click, so the rules are put in anew, which drops it.
  let link = null, opens = false;
  addEventListener('pointerdown', (event) => { link = event.target.closest?.('a[href]'); opens = false; }, true);
  addEventListener('click', (event) => {
    opens = !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.shiftKey && link?.target !== '_blank';
  });
  const released = () => {
    if (!link) return;
    link = null;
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
