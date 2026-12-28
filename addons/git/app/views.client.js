
function gitField(id) {
  const el = CLP_ROOT.getElementById(id);
  return el ? el.value.trim() : '';
}

function gitSitePath(domain, suffix) {
  return '/api/sites/' + encodeURIComponent(domain) + suffix;
}

async function gitAction(request, done, failedAs, onError, shown) {
  busy(true);
  try {
    await showGitChange(await request(), done, shown);
  } catch (e) {
    busy(false);
    if (onError) onError(e);
    notify(failedAs + e.message, 'error');
  }
}

async function saveGitConfig(domain) {
  const payload = {
    remote: gitField('git-remote'),
    branch: gitField('git-branch'),
    directory: gitField('git-directory'),
    postDeploy: gitField('git-post-deploy'),
  };
  if (!payload.remote || !payload.branch) {
    notify('Enter the repository URL and the branch to deploy.', 'error');
    return false;
  }
  await gitAction(() => sendJson(gitSitePath(domain, '/config'), payload, 'PUT'), 'Repository settings saved.', 'Could not save: ');
  return false;
}

async function forgetGitSite(domain) {
  const accepted = await confirmAction({
    title: 'Stop deploying this site?',
    text: 'The repository settings for ' + domain + ' are removed.',
    details: ['The checked-out files stay where they are.', 'The deploy key stays with the site user.'],
    confirmLabel: 'Stop deploying',
    danger: true,
  });
  if (accepted) await gitAction(() => call(gitSitePath(domain, '/config'), { method: 'DELETE' }), 'Repository disconnected.', 'Could not remove the settings: ', null, true);
}

async function generateGitKey(domain, replace) {
  if (replace && !await confirmAction({
    title: 'Replace the deploy key?',
    text: 'A new key is generated for ' + domain + '.',
    details: ['Deployments fail until the new public key is added to the repository.'],
    confirmLabel: 'Replace key',
    danger: true,
  })) return;
  await gitAction(() => sendJson(gitSitePath(domain, '/key'), { replace: replace === true }),
    'Deploy key generated. Add it to your repository before deploying.', 'Could not generate the key: ');
}

// A mode, not an action: no confirmation either way, and the switch goes back
// where it was if the change did not take.
function setGitWebhook(domain, on) {
  return gitAction(
    () => on ? sendJson(gitSitePath(domain, '/webhook'), {}) : call(gitSitePath(domain, '/webhook'), { method: 'DELETE' }),
    'Push to deploy updated.',
    'Could not change push to deploy: ',
    () => {
      const box = CLP_ROOT.getElementById('git-webhook-toggle');
      if (box) box.checked = !on;
    },
    true,
  );
}

async function rotateGitWebhook(domain) {
  if (!await confirmAction({
    title: 'Rotate the webhook URL?',
    text: 'A new URL is generated for ' + domain + '.',
    details: ['Deliveries fail until the new URL is pasted back into the repository.'],
    confirmLabel: 'Rotate URL',
    danger: true,
  })) return;
  await gitAction(() => sendJson(gitSitePath(domain, '/webhook'), { replace: true }),
    'Webhook URL rotated. Update it in your repository.', 'Could not rotate the URL: ');
}

async function deployGitSite(domain) {
  clearNotice();
  await gitAction(async () => {
    const body = await sendJson('/api/deployments', { domain: domain });
    followGitJob(body.data.job);
    return {};
  }, 'Deployment started for ' + domain + '.', 'Could not start the deployment: ');
}

// The fleet answer to "deploy these": one request per site, reported together,
// so a failure names the site it belongs to instead of stopping the rest.
async function deployGitSelected() {
  const domains = selectedRows().map(function (row) { return row.dataset.domain; });
  if (domains.length === 0) return;
  const accepted = await confirmAction({
    title: 'Deploy ' + plural(domains.length, 'site') + '?',
    text: 'Each site fetches its configured branch and runs its post-deploy command.',
    details: domains,
    confirmLabel: 'Deploy',
  });
  if (!accepted) return;
  busy(true);
  const failed = [];
  const jobs = [];
  for (const domain of domains) {
    try {
      jobs.push((await sendJson('/api/deployments', { domain: domain })).data.job);
    } catch (e) {
      failed.push(domain + ': ' + e.message);
    }
  }
  try {
    if (jobs.length) await refreshGit();
  } catch (e) {
    failed.push('Could not refresh deployments: ' + e.message);
  }
  busy(false);
  jobs.forEach(followGitJob);
  if (failed.length) notify('Some deployments did not start. ' + failed.join(' '), 'error');
  else announce('Started ' + plural(domains.length, 'deployment') + '.');
}

// The path is completed to a URL by the browser, which knows exactly which
// address the operator reached the panel on -- including behind a proxy that
// rewrites Host, where the address seen by the manager would be wrong.
function initGitWebhookUrl() {
  const block = CLP_ROOT.getElementById('git-webhook-url');
  if (!block) return;
  const url = location.origin + block.getAttribute('data-path');
  block.textContent = url;
  const curl = CLP_ROOT.getElementById('git-webhook-curl');
  if (curl) curl.textContent = 'curl -X POST ' + url;
}

function paintGit(html) {
  repaintView(CLP_ROOT.getElementById('clp-content'), html);
  busy(false);
  initGit();
}

async function refreshGit() {
  const site = CLP_ROOT.querySelector('[data-git-domain]');
  const domain = site ? site.getAttribute('data-git-domain') : '';
  const reply = await call('/api/view' + (domain ? '?domain=' + encodeURIComponent(domain) : ''));
  paintGit(reply.html);
}

/** `shown`: the page shows the result by itself, so it is only read out. */
async function showGitChange(reply, done, shown) {
  try {
    if (reply.html) paintGit(reply.html);
    else await refreshGit();
    if (shown) announce(done);
    else notify(done, 'ok');
  } catch (e) {
    busy(false);
    notify(done + ' The page could not be refreshed: ' + e.message, 'warn');
  }
}

async function gitJobFinished(job) {
  try {
    await refreshGit();
    notify(job.state === 'done' ? 'Deployment completed.' : 'Deployment failed: ' + (job.error || job.step),
      job.state === 'done' ? 'ok' : 'error');
  } catch (e) {
    busy(false);
    notify('Could not refresh the deployment: ' + e.message, 'error');
  }
}

// The fleet shows no log, so one request asks about every running deployment
// instead of a stream for each.
const fleetJobs = new Set();
let fleetPolling = false;

function followGitJob(id) {
  if (CLP_ROOT.querySelector('[data-git-domain]')) {
    watchJob(id, null, gitJobFinished);
    return;
  }
  fleetJobs.add(id);
  if (fleetPolling) return;
  fleetPolling = true;
  pollUntil(async function () {
    try {
      await checkFleetJobs();
    } catch (error) {
      // That ends the polling; a deployment started after signing in again starts it anew.
      if (error.signedOut) fleetPolling = false;
      throw error;
    }
    fleetPolling = fleetJobs.size > 0;
    return !fleetPolling;
  }, 4000);
}

async function checkFleetJobs() {
  // A repaint would close it.
  if (CLP_ROOT.querySelector('dialog[open]')) return;
  // One followed from here on may have started after the list was read.
  const asked = new Set(fleetJobs);
  const running = new Set();
  const ended = [];
  (await call('/api/jobs')).jobs.forEach(function (job) {
    if (!asked.has(job.id)) return;
    if (job.state === 'done' || job.state === 'failed') ended.push(job);
    else running.add(job.id);
  });
  const settled = Array.from(asked).filter(function (id) { return !running.has(id); });
  if (!settled.length) return;
  await refreshGit();
  settled.forEach(function (id) { fleetJobs.delete(id); });
  const failed = ended.filter(function (job) { return job.state === 'failed'; });
  if (failed.length) {
    notify(failed.map(function (job) { return 'Deployment failed for ' + job.domain + ': ' + (job.error || job.step); }).join('; '), 'error');
  } else if (ended.length) {
    notify(ended.length === 1 ? 'Deployment completed for ' + ended[0].domain + '.' : ended.length + ' deployments completed.', 'ok');
  }
}

function initGit() {
  initGitWebhookUrl();
  const watch = CLP_ROOT.getElementById('job-watch');
  if (watch) followGitJob(watch.getAttribute('data-job'));
  CLP_ROOT.querySelectorAll('tr[data-job]').forEach(function (row) { followGitJob(row.getAttribute('data-job')); });
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initGit);
} else {
  initGit();
}
