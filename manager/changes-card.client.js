/** ?changes=b: opening the card reads all the notes in it. */
function readChanges(summary) {
  if (summary.parentNode.open) return;
  markNewsRead(Array.from(summary.querySelectorAll('[data-changed]')).map((name) => CLP_ROOT.getElementById('addon-' + name.dataset.changed)));
}

function openChanges(button) {
  const card = CLP_ROOT.getElementById('addon-changes-open');
  readChanges(card.querySelector('summary'));
  card.open = true;
  const notes = CLP_ROOT.getElementById('release-changes-' + button.closest('.addon-item').dataset.managerJobCard);
  notes.open = true;
  notes.parentNode.scrollIntoView();
  notes.querySelector('summary').focus({ preventScroll: true });
}
