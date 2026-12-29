async function saveBranding(body, shown) {
  clearNotice();
  clearDialogError();
  busy(true);
  try {
    const reply = await sendJson('/api/branding', body);
    busy(false);
    if (shown) announce('Saved.');
    else notify('Saved.', 'ok');
    return reply.data.branding;
  } catch (error) {
    busy(false);
    const dialog = document.querySelector('dialog[open]');
    if (dialog && !error.data) showDialogError(dialog, error.message);
    else notify(error.message, 'error');
    // Saved, but the panel's templates were not rendered again.
    return error.data ? error.data.branding : null;
  }
}

async function setBrandingSwitch(input) {
  const wanted = input.checked;
  const branding = await saveBranding({ [input.dataset.setting]: wanted }, true);
  if (!branding) input.checked = !wanted;
}

function paintTile(tile, name) {
  tile.querySelector('img').src = name ? CLP_BASE + '/branding/' + name : tile.dataset.fallback;
  tile.querySelector('.text-btn').hidden = !name;
}

async function uploadLogo(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  if (file.size > 512 * 1024) { notify('Images are limited to 512 KB.', 'error'); return; }
  const data = await new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onload = function () { resolve(String(reader.result).split(',')[1] || ''); };
    reader.onerror = function () { reject(reader.error); };
    reader.readAsDataURL(file);
  });
  const tile = input.closest('.branding-tile');
  const branding = await saveBranding({ logo: { slot: tile.dataset.slot, data: data } }, true);
  if (branding) paintTile(tile, branding.logos[tile.dataset.slot]);
}

async function resetLogo(button) {
  const tile = button.closest('.branding-tile');
  const branding = await saveBranding({ logo: { slot: tile.dataset.slot, data: '' } }, true);
  if (branding) paintTile(tile, branding.logos[tile.dataset.slot]);
}

async function saveBrandingText(event) {
  event.preventDefault();
  const area = event.target.querySelector('textarea');
  if (!await saveBranding({ [area.name]: area.value })) return;
  area.defaultValue = area.value;
  event.target.closest('dialog').close();
}

function warnUnsavedText(dialog) {
  const area = dialog.querySelector('textarea');
  if (area.value !== area.defaultValue) notify('Your changes are not saved yet. Edit still has them.', 'warn');
}
