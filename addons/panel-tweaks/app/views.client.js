
async function setTweak(input) {
  const key = input.dataset.tweak;
  const wanted = input.checked;
  clearNotice();
  busy(true);
  // A Sites page draws from its tab's last reply until the next one lands, and
  // that one was given under the old switches. Moving the revision every tab
  // shares tells each one its copy is out of date. Moved before the save, so a
  // save that half fails moves it too, and again after it, so a Sites page
  // that loaded during the save does not keep the old switches as current.
  const moveRevision = () => { try { localStorage.setItem('clp_tweaks_rev', String(Date.now())); } catch (e) {} };
  moveRevision();
  try {
    const reply = await call('/api/tweaks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [key]: wanted }),
    });
    input.closest('.tweak-row').classList.toggle('is-enabled', wanted);
    const frame = document.getElementById('preview-frame');
    if (frame) frame.src = CLP_BASE + '/preview?refresh=' + Date.now();
    busy(false);
    // After busy(), which restores every control to what it was disabled as.
    syncDependents(key, wanted);
    if (key === 'diskUsage' && wanted) {
      const button = input.closest('.tweak-row').querySelector('.tweak-scan .btn');
      if (button) { await measureNow(button); return; }
    }
    notify('Saved.', 'ok');
  } catch (error) {
    // A reply carrying data saved the switch and failed to write the panel's
    // copy of it, so putting the switch back would show the opposite of what
    // is stored.
    if (error.data) {
      input.closest('.tweak-row').classList.toggle('is-enabled', wanted);
      busy(false);
      syncDependents(key, wanted);
    } else {
      input.checked = !wanted;
      busy(false);
    }
    notify(error.message, 'error');
  } finally {
    moveRevision();
  }
}

// A nested switch follows its parent: the action turns it off with the parent,
// and it cannot be reached again until the parent is back on.
function syncDependents(key, on) {
  if (key === 'branding') document.getElementById('branding-card').hidden = !on;
  for (const child of document.querySelectorAll('[data-tweak-parent="' + key + '"]')) {
    child.disabled = !on;
    if (on || !child.checked) continue;
    child.checked = false;
    child.closest('.tweak-row').classList.remove('is-enabled');
  }
}

async function measureNow(button) {
  clearNotice();
  button.disabled = true;
  try {
    const reply = await call('/api/measure', { method: 'POST' });
    followMeasurement(reply.data.job);
    notify(reply.data.attached
      ? 'A measurement was already running; this follows it.'
      : 'Measuring. It runs in the background, so you can keep using the page or reload it.', 'ok');
  } catch (error) {
    button.disabled = false;
    notify(error.message, 'error');
  }
}

function measureControls() {
  const scan = document.querySelector('.tweak-scan');
  return scan && {
    summary: scan.querySelector('.tweak-scan-summary'),
    progress: scan.querySelector('.job-progress'),
    button: scan.querySelector('.btn'),
  };
}

function followMeasurement(job) {
  const parts = measureControls();
  if (!parts) return;
  parts.progress.dataset.job = job.id;
  parts.progress.hidden = false;
  parts.summary.hidden = true;
  parts.button.disabled = true;
  parts.button.textContent = 'Measuring…';
  paintJobProgress(job);
  followJobProgress(measurementFinished);
}

function measurementFinished(job) {
  const parts = measureControls();
  if (parts) {
    parts.progress.hidden = true;
    parts.progress.dataset.job = '';
    parts.summary.hidden = false;
    parts.button.disabled = false;
    parts.button.textContent = 'Measure now';
  }
  if (job.state !== 'done' || !job.result) {
    notify('The measurement failed: ' + (job.error || job.step), 'error');
    return;
  }
  const result = job.result;
  const total = result.measured + result.skipped;
  if (parts) parts.summary.textContent = result.measured + ' of ' + total +
    ' site' + (total === 1 ? '' : 's') + ' measured, just now.';
  const sitesTable = document.querySelector('[data-tweak="sitesTable"]');
  const frame = document.getElementById('preview-frame');
  if (sitesTable && sitesTable.checked && frame) frame.src = CLP_BASE + '/preview?refresh=' + Date.now();
  const skipped = result.skipped ? ', ' + result.skipped + ' skipped' : '';
  notify(result.measured + (result.measured === 1 ? ' site measured' : ' sites measured') + skipped + '.', 'ok');
}

// Only the desktop Phone preview adds an inner gutter; an actual phone uses
// the surrounding page's padding.
const previewMobileScreen = window.matchMedia('(max-width: 760px)');

function syncPreviewGutter() {
  const frame = document.getElementById('preview-frame');
  const inner = frame && frame.contentDocument;
  if (!inner) return;
  const wrap = document.querySelector('.preview-frame');
  const framedPhone = !previewMobileScreen.matches && wrap && wrap.classList.contains('is-phone');
  inner.documentElement.classList.toggle('clp-preview-framed-phone', !!framedPhone);
}

// The card is narrower than the window, and a frame of its width would draw a
// desktop's Sites page as the phone cards. So This screen lays the frame out at
// the window's width, up to the panel's own limit, and shrinks it to fit.
const PREVIEW_MAX_WIDTH = 1240;
let previewScale = 1;

function scalePreview(frame) {
  const wrap = frame.parentElement;
  if (!wrap.clientWidth) return;
  const fits = previewMobileScreen.matches || wrap.classList.contains('is-phone');
  const width = fits ? 0 : Math.min(window.innerWidth, PREVIEW_MAX_WIDTH);
  previewScale = width > wrap.clientWidth ? wrap.clientWidth / width : 1;
  frame.style.width = previewScale === 1 ? '' : width + 'px';
  frame.style.transform = previewScale === 1 ? '' : 'scale(' + previewScale + ')';
  fitPreviewWrap(frame);
}

function fitPreviewWrap(frame) {
  frame.parentElement.style.height = previewScale === 1 ? '' : Math.ceil(frame.offsetHeight * previewScale) + 2 + 'px';
}

let previewObserver = null;
let previewObservedDoc = null;

// The frame is this origin's, so its document can be measured directly: it
// grows when the injected script fills the columns, and again whenever a
// column is switched on inside it.
function fitPreview() {
  const frame = document.getElementById('preview-frame');
  if (!frame) return;
  scalePreview(frame);
  const inner = frame.contentDocument;
  const content = inner && inner.getElementById('clp-preview');
  if (!content) return;
  syncPreviewGutter();
  // The wrapper's height, not the document's or the body's: CloudPanel gives
  // both of those a height of their own, which inside a frame is the frame's
  // height, so measuring either would only ever grow it.
  const measure = () => {
    frame.style.height = Math.max(160, Math.ceil(content.getBoundingClientRect().height)) + 'px';
    fitPreviewWrap(frame);
  };
  measure();
  if (window.ResizeObserver && previewObservedDoc !== inner) {
    if (previewObserver) previewObserver.disconnect();
    previewObserver = new ResizeObserver(measure);
    previewObserver.observe(content);
    previewObservedDoc = inner;
  }
}

function setPreviewWidth(button) {
  const wrap = document.querySelector('.preview-frame');
  for (const other of button.parentElement.children) other.classList.toggle('is-active', other === button);
  wrap.classList.toggle('is-phone', button.dataset.width !== '0');
  fitPreview();
}

// Before the frame loads, so its first paint is already at the right width.
fitPreview();

// Re-measure the preview iframe when the Sites section becomes visible.
if (document.addEventListener) {
  window.addEventListener('resize', fitPreview);
  document.addEventListener('clp:section-change', function (event) {
    if (event.detail && event.detail.section === 'sites') fitPreview();
  });
}

// A page drawn while a measurement runs follows it from the start.
followJobProgress(measurementFinished);
