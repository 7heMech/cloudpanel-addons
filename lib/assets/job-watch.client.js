
function jobElement(root, id) {
  const scope = root || CLP_ROOT;
  return scope.querySelector ? scope.querySelector('#' + id) : CLP_ROOT.getElementById(id);
}

const JOB_LABELS = { queued: 'Queued', running: 'Running', done: 'Done', failed: 'Failed', partial: 'Partly done', reconnecting: 'Reconnecting' };

// The page's own word for a state, such as Git's Deploying, stays while the
// state does, and is kept as data-<state> for when a reconnect returns to it.
function paintJobState(badge, state) {
  const was = /\bstate-(\w+)/.exec(badge.className);
  if (was && was[1] === state) return;
  if (was) badge.dataset[was[1]] = badge.textContent;
  badge.textContent = badge.dataset[state] || JOB_LABELS[state] || state;
  badge.className = 'badge state-' + state;
}

function updateJobUI(job, log, root) {
  if (!job) return false;
  const state = jobElement(root, 'job-state');
  if (state) paintJobState(state, job.state || 'unknown');
  const step = jobElement(root, 'job-step');
  if (step) step.textContent = job.step || '';
  const pre = jobElement(root, 'job-log');
  if (pre) {
    const details = pre.closest ? pre.closest('details') : null;
    if (details && !details.dataset.logBound) {
      details.dataset.logBound = 'true';
      details.addEventListener('toggle', function () {
        if (!details.open) details.dataset.userClosed = 'true';
        else delete details.dataset.userClosed;
      });
    }
    if (log !== undefined) {
      pre.textContent = log || (pre.dataset && pre.dataset.empty ? '' : '(no output yet)');
      pre.scrollTop = pre.scrollHeight;
      if (log && log.trim() && details && !details.open && !details.dataset.userClosed) {
        details.open = true;
      }
    }
  }
  return job.state === 'done' || job.state === 'failed' || job.state === 'partial';
}

function showJobReconnecting(root) {
  const state = jobElement(root, 'job-state');
  if (state) paintJobState(state, 'reconnecting');
  const step = jobElement(root, 'job-step');
  if (step) step.textContent = 'Reconnecting…';
}

// The server sends {job, log}; tolerate the {data:{...}} envelope too, because
// the polling fallback reads the JSON reply from that same route.
function jobPayload(raw) {
  const body = raw && raw.data ? raw.data : raw;
  return body || {};
}

const watchedJobs = new Set();

/** `onUpdate` gets the job each time it is painted. */
function watchJob(id, root, onDone, onUpdate) {
  if (watchedJobs.has(id)) return;
  watchedJobs.add(id);
  let finished = false;
  const paint = function (payload) {
    if (onUpdate && payload.job) onUpdate(payload.job);
    return updateJobUI(payload.job, payload.log, root);
  };
  const done = function (close, job) {
    if (finished) return true;
    finished = true;
    if (close) close();
    Promise.resolve().then(function () {
      return (onDone || repaintPage)(job);
    }).catch(function (error) {
      busy(false);
      notify('Could not refresh the job: ' + error.message, 'error');
    });
    return true;
  };

  // A log that appears a second after the line was written reads as a live
  // console; one that appears five seconds later reads as a hung page. Polling
  // covers a proxy that will not stream and a browser without EventSource.
  if (typeof EventSource !== 'undefined') {
    const es = new EventSource(CLP_BASE + '/api/jobs/' + encodeURIComponent(id) + '/events');
    es.onmessage = function (ev) {
      if (finished) return;
      try {
        const payload = jobPayload(JSON.parse(ev.data));
        if (paint(payload)) done(function () { es.close(); }, payload.job);
      } catch (e) {}
    };
    es.addEventListener('restarting', function () {
      if (!finished) showJobReconnecting(root);
    });
    // The session went away under the stream. Reloading lands on the gate,
    // which sends the browser to the login page.
    es.addEventListener('unauthorized', function () {
      es.close();
      location.reload();
    });
    es.onerror = function () {
      if (finished) return;
      es.close();
      showJobReconnecting(root);
      waitForManager(id, done, paint);
    };
    return;
  }
  pollJob(id, done, paint);
}

function waitForManager(id, done, paint) {
  let stopped = false;
  async function tick() {
    if (stopped) return;
    try {
      const res = await fetch(CLP_BASE + '/health', {
        cache: 'no-store',
        headers: { 'Accept': 'application/json' },
      });
      // A session that lapsed during the restart is redirected to the login
      // page, which fetch follows and reports as a perfectly good 200. Waiting
      // for it would spin here forever; reloading lands on the gate instead.
      if (res.redirected) {
        stopped = true;
        location.reload();
        return;
      }
      const body = res.ok ? await res.json().catch(function () { return null; }) : null;
      if (body && body.ok === true) {
        stopped = true;
        pollJob(id, done, paint, 20);
        return;
      }
    } catch (e) {}
    setTimeout(tick, 150);
  }
  tick();
}

// An update ends right after its restart, so its first few asks are quick.
function pollJob(id, done, paint, quick) {
  pollUntil(async function () {
    const payload = jobPayload(await call('/api/jobs/' + encodeURIComponent(id)));
    const ended = paint(payload) && done(null, payload.job);
    if (ended || !quick || --quick) return ended;
    pollJob(id, done, paint);
    return true;
  }, quick ? 250 : 2000, { now: true, onSignedOut: function () { location.reload(); } });
}

async function repaintPage(job) {
  try {
    const res = await fetch(location.href, { cache: 'no-store', headers: { 'Accept': 'text/html' } });
    // A lapsed session is redirected to the login page; reloading lands on the
    // gate, which sends the browser there.
    if (res.redirected) {
      location.reload();
      return false;
    }
    if (!res.ok) throw new Error('the page answered ' + res.status);
    const next = new DOMParser().parseFromString(await res.text(), 'text/html');
    const view = next.getElementById('clp-content');
    const holder = CLP_ROOT.getElementById('clp-content');
    if (!view || !holder) throw new Error('the page has no view to repaint');
    repaintView(holder, view.innerHTML);
    // An addon switched on or off can bring Access into the header's menu, or take it away.
    const access = CLP_ROOT.getElementById('clp-access-tab');
    const nextAccess = next.getElementById('clp-access-tab');
    if (access && nextAccess) access.hidden = nextAccess.hidden;
    if (job) notify(job.state === 'done' ? 'Job completed.' : 'Job failed: ' + (job.error || job.step),
      job.state === 'done' ? 'ok' : 'error');
    return true;
  } catch (error) {
    notify('The job finished, but the page could not be refreshed: ' + error.message, 'warn');
    return false;
  } finally {
    busy(false);
  }
}
