// Server-rendered HTML for the Git addon. Every interpolated value goes through
// esc(): remote URLs, branch names, commit subjects and a post-deploy command
// all come from outside this process and are drawn for an operator whose
// session can change any site on the box.

import { esc } from "../../../lib/app-http";
import {
  ATTENTION_RANK, createAddonChrome, FLEET_FOOTER_HTML, FLEET_SELECTION_HTML, FLEET_ROW_SELECTION_JS, JOB_WATCH_JS, fleetFilterHtml, filterWord, valueFilters, jobStateClass,
  sinceText, whenText,
} from "../../../lib/app-ui";
import { siteTypeLabel } from "../../../lib/site-context";
import { mountPath } from "../../../lib/mount";
import { copyBlock, jobLogBlock } from "../../../lib/notices";
import {
  JOB_RETENTION_DAYS, MAX_BRANCH_LENGTH, MAX_DIRECTORY_LENGTH, MAX_POST_DEPLOY_LENGTH, MAX_REMOTE_LENGTH, usesDeployKey,
} from "../action";
import { gitHookPath } from "./hook";
import type { GitSiteStatus } from "./service";

const BASE = mountPath("git");

// Only what the shared shell does not carry.
import STYLE from "./views.css" with { type: "text" };

/**
 * The pages' inline script.
 *
 * Element lookups go through CLP_ROOT, which is the shadow root when this page
 * is mounted inside CloudPanel's own site page.
 */
import CLIENT_JS from "./views.client.js" with { type: "text" };
export { CLIENT_JS };

export const { layout, fragment } = createAddonChrome(
  { base: BASE, css: STYLE, script: `${JOB_WATCH_JS}\n${FLEET_ROW_SELECTION_JS}\n${CLIENT_JS}` },
  "git",
);

/**
 * What the last delivery did.
 *
 * The recorded outcome says what the delivery itself decided; when it started a
 * deployment that has since finished, that job is the better answer, because
 * "started a deployment" three minutes after the deployment failed is not what
 * the operator came to find out.
 */
function deliveryLine(site: GitSiteStatus): string {
  const webhook = site.config?.webhook;
  if (!webhook) return "";
  if (!webhook.lastDeliveryAt) return "No delivery yet.";
  const job = webhook.lastDeliveryJob && site.lastJob?.id === webhook.lastDeliveryJob ? site.lastJob : null;
  const what = !job ? webhook.lastDelivery
    : job.state === "done" ? `deployed ${job.result?.commit?.shortHash ?? site.config?.branch ?? "the branch"}`
    : job.state === "failed" ? "the deployment failed"
    : "deploying now";
  return `Last delivery ${sinceText(webhook.lastDeliveryAt)}: ${what}`;
}

/** A delivery the token let in that deployed nothing, other than a push to another branch. */
function deliveryRefused(site: GitSiteStatus): boolean {
  const outcome = site.config?.webhook?.lastDelivery ?? "";
  return outcome.startsWith("ignored: ") && !outcome.startsWith("ignored: the push was for");
}

function running(site: GitSiteStatus): boolean {
  return site.lastJob?.state === "queued" || site.lastJob?.state === "running";
}

function stateLabel(state: string): string {
  return ({ queued: "Queued", running: "Deploying", done: "Deployed", failed: "Failed" } as Record<string, string>)[state] ?? state;
}

/** Compact display only; the original remote stays in the settings and title. */
function repositoryName(remote: string): string {
  const path = remote.includes("://") ? remote.replace(/^[^:]+:\/\/[^/]+\//, "") : remote.replace(/^[^:]+:/, "");
  return path.replace(/\.git$/, "");
}

function relativeTime(iso: string): string {
  return iso ? `<time datetime="${esc(iso)}" title="${esc(whenText(iso))}">${esc(sinceText(iso))}</time>` : "—";
}

export interface GitSiteViewOptions {
  canWrite?: boolean;
  preview?: boolean;
}

function statusCard(site: GitSiteStatus, log: string, options: GitSiteViewOptions = {}): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  const config = site.config;
  const job = site.lastJob;
  const deployed = site.commit !== null || job !== null;
  const finished = !job || job.state === "done" || job.state === "failed";
  const deployButton = canWrite
    ? `<button class="btn${site.publicKey || !config || !usesDeployKey(config.remote) ? " btn-primary" : ""}" id="git-deploy" type="button"${preview ? " disabled" : ` onclick="deployGitSite('${esc(site.domain)}')"${running(site) ? " disabled" : ""}`}>${running(site) ? "Deploying…" : "Deploy now"}</button>`
    : "";
  return `
    <div class="card git-status" id="git-job-card">
      <div class="git-commit">
        <div>
          <h2>${site.commit ? esc(site.commit.subject) : running(site) ? "First deployment in progress" : "Not deployed yet"}</h2>
          <p class="hint">${site.commit
            ? `<span class="mono" title="${esc(site.commit.hash)}">${esc(site.commit.shortHash)}</span> by ${esc(site.commit.author || "an unknown author")}, committed ${site.commit.committedAt ? relativeTime(site.commit.committedAt) : "at an unknown time"}`
            : running(site)
              ? "Its commit shows here when it ends."
              : !canWrite
                ? "The repository is connected, but its files have not been fetched."
                : config && usesDeployKey(config.remote)
                  ? `${site.publicKey ? "Add the deploy key below" : "Generate the deploy key below, add it"} to your repository, then select Deploy now.`
                  : "Select Deploy now to fetch the repository's files."}</p>
        </div>
        ${deployed ? "" : deployButton}
      </div>
      ${deployed ? `<div class="git-deployment">
        <div class="git-deployment-state">${job
          ? `<span class="badge ${jobStateClass(job.state)}" id="job-state" data-running="${esc(stateLabel("running"))}" data-done="${esc(stateLabel("done"))}">${esc(stateLabel(job.state))}</span>
          <span class="hint" id="git-job-meta">${relativeTime(job.startedAt || job.createdAt)} · ${job.startedBy === "push" ? "push" : "manual"}</span>`
          : `<span class="hint">No deployment in the last ${JOB_RETENTION_DAYS} days</span>`}</div>
        ${deployButton}
      </div>` : ""}
      ${job ? `<div class="step" id="job-step">${esc(!finished ? job.step : "")}</div>` : ""}
      ${job?.error ? `<div class="alert" id="git-job-error">${esc(job.error)}</div>` : ""}
      ${job ? `<details id="git-output" class="git-output"${job.state === "failed" ? " open" : ""}>
        <summary>Deployment output</summary>
        ${jobLogBlock(log)}
      </details>` : ""}
      ${job && !finished && !preview ? `<div id="job-watch" data-job="${esc(job.id)}" hidden></div>` : ""}
    </div>`;
}

export function siteView(site: GitSiteStatus, log: string, options: GitSiteViewOptions = {}): string {
  const canWrite = options.canWrite !== false;
  const unconfigured = canWrite
    ? `<div class="git-setup">${repositoryForm(site, options)}</div>`
    : `<div class="card"><h2>Not configured</h2><p class="hint">Git Deploy is not connected for ${esc(site.domain)}. Site Write access is required to connect a repository.</p></div>`;
  return `
    <div class="page-heading" data-git-domain="${esc(site.domain)}">
      <h1>Git Deploy</h1>
    </div>
    ${site.configured ? `${statusCard(site, log, options)}${settingsCard(site, options)}` : unconfigured}`;
}

function summary(title: string, hint: string, id = ""): string {
  return `<summary><span class="git-summary-text"><span class="summary-title">${title}</span><span class="hint"${id ? ` id="${id}"` : ""}>${hint}</span></span></summary>`;
}

const ROTATE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.6L20 8.7"/><path d="M20 4v4.7h-4.7"/></svg>';

/** Repository, deploy key and push to deploy: each set once, so each is a row that opens. */
function settingsCard(site: GitSiteStatus, options: GitSiteViewOptions = {}): string {
  const config = site.config!;
  const keyNeeded = usesDeployKey(config.remote);
  const keyMissing = keyNeeded && !site.publicKey;
  const repository = `
    <details class="disclosure" id="git-repository-settings">
      ${summary("Repository settings", esc([repositoryName(config.remote), config.branch, config.postDeploy].filter(Boolean).join(" · ")))}
      ${repositoryForm(site, options)}
    </details>`;
  const key = keyNeeded ? deployKeySection(site, keyMissing || !site.commit, options) : "";
  return `
    <div class="card git-settings">
      ${keyMissing ? key + repository : repository + key}
      ${webhookSection(site, options)}
    </div>`;
}

function repositoryForm(site: GitSiteStatus, options: GitSiteViewOptions = {}): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  const config = site.config;
  if (!canWrite && config) {
    return `<dl class="kv">
      <dt>Repository URL</dt><dd class="mono">${esc(config.remote)}</dd>
      <dt>Branch</dt><dd class="mono">${esc(config.branch)}</dd>
      ${config.directory ? `<dt>Deploy into</dt><dd class="mono">~/htdocs/${esc(site.domain)}/${esc(config.directory)}</dd>` : ""}
      ${config.postDeploy ? `<dt>Post-deploy command</dt><dd class="mono">${esc(config.postDeploy)}</dd>` : ""}
    </dl>`;
  }
  const disabled = preview ? " disabled" : "";
  const fields = `
      <form class="git-repo-form" onsubmit="${preview ? "return false" : `event.preventDefault(); saveGitConfig('${esc(site.domain)}')`}">
        <div class="form-grid">
          <div class="form-field">
            <label class="required" for="git-remote">Repository URL</label>
            <input id="git-remote" type="text" required maxlength="${MAX_REMOTE_LENGTH}" spellcheck="false" autocapitalize="off"
              placeholder="git@github.com:owner/repo.git" value="${esc(config?.remote ?? "")}"${disabled}>
            <div class="hint">Use SSH for a private repository.</div>
          </div>
          <div class="form-field">
            <label class="required" for="git-branch">Branch</label>
            <input id="git-branch" type="text" required maxlength="${MAX_BRANCH_LENGTH}" spellcheck="false" autocapitalize="off"
              placeholder="main" value="${esc(config?.branch ?? "main")}"${disabled}>
          </div>
          <div class="form-field">
            <label for="git-post-deploy">Post-deploy command</label>
            <input id="git-post-deploy" type="text" maxlength="${MAX_POST_DEPLOY_LENGTH}" spellcheck="false" autocapitalize="off"
              placeholder="composer install --no-dev" value="${esc(config?.postDeploy ?? "")}"${disabled}>
            <div class="hint">Optional. Runs as ${esc(site.siteUser)} in the deployed directory after every deployment.</div>
          </div>
          <div class="form-field">
            <label for="git-directory">Deploy into</label>
            <input id="git-directory" type="text" maxlength="${MAX_DIRECTORY_LENGTH}" spellcheck="false" autocapitalize="off"
              placeholder="The site directory" value="${esc(config?.directory ?? "")}"${disabled}>
            <div class="hint">Optional. A subdirectory of <span class="mono">~/htdocs/${esc(site.domain)}</span></div>
          </div>
        </div>
        <div class="form-actions">
          ${site.configured ? `<button class="btn btn-danger" type="button" title="Disconnect the repository and keep the deployed files"${preview ? " disabled" : ` onclick="forgetGitSite('${esc(site.domain)}')"`}>Stop deploying</button>` : ""}
          <button class="btn btn-primary" type="submit"${disabled}>${site.configured ? "Save changes" : "Connect repository"}</button>
        </div>
      </form>`;

  return site.configured ? fields : `
    <div class="card">
      <div class="git-setup-intro"><h2>Connect your repository</h2><p class="hint">With an SSH URL, saving also generates a deploy key to add to the repository.</p></div>
      ${fields}
    </div>`;
}

function deployKeySection(site: GitSiteStatus, open: boolean, options: GitSiteViewOptions = {}): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  return `
    <details class="disclosure" id="git-deploy-key"${open ? " open" : ""}>
      ${summary("Deploy key", site.publicKey ? "SSH access to your repository" : canWrite ? "Missing" : "Not generated")}
        ${
          site.publicKey
            ? `<p class="hint">Add this public key to your repository's deploy keys. The private key stays on this server.</p>
        <div class="key-block">
          ${copyBlock(site.publicKey, "Deploy key", { id: "git-public-key", disabled: preview })}
          ${canWrite ? `<div class="actions">
            <button class="btn btn-danger" type="button"${preview ? " disabled" : ` onclick="generateGitKey('${esc(site.domain)}', true)"`}>Replace key</button>
          </div>` : ""}
        </div>`
            : canWrite
              ? `<p class="hint">Generate a key, then add its public half to your repository before deploying.</p>
        <div class="actions">
          <button class="btn btn-primary" type="button"${preview ? " disabled" : ` onclick="generateGitKey('${esc(site.domain)}', false)"`}>Generate deploy key</button>
        </div>`
              : `<p class="hint">No deploy key has been generated for this site yet.</p>`
        }
    </details>`;
}

/**
 * Push to deploy: a switch that mints the URL and a switch that invalidates it.
 *
 * The URL is the whole credential, so it is shown the way the deploy key is --
 * read-only with a Copy button -- and Rotate is the only control here that
 * confirms, because every delivery fails until the new URL is pasted back.
 */
function webhookSection(site: GitSiteStatus, options: GitSiteViewOptions = {}): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  const webhook = site.config?.webhook ?? null;
  if (!canWrite) {
    return `
      <div class="git-push-row">
        <span class="git-summary-text"><span class="summary-title">Push to deploy</span><span class="hint">${
          webhook ? `On. ${esc(deliveryLine(site))}` : "Off."
        }</span></span>
      </div>`;
  }
  const toggle = `<label class="switch git-push-switch">
      <input id="git-webhook-toggle" type="checkbox"${webhook ? " checked" : ""}
        aria-label="Push to deploy for ${esc(site.domain)}"${preview ? " disabled" : `
        onchange="setGitWebhook('${esc(site.domain)}', this.checked)"`}><span></span>
    </label>`;
  if (!webhook) {
    return `
      <div class="git-push-row">
        <span class="git-summary-text"><span class="summary-title">Push to deploy</span><span class="hint">Off. Turn it on to deploy from your repository or CI.</span></span>
        ${toggle}
      </div>`;
  }
  if (preview || !webhook.token) {
    return `
      <div class="git-push-row">
        <span class="git-summary-text"><span class="summary-title">Push to deploy</span><span class="hint">${esc(deliveryLine(site))} (Webhook URL hidden in preview.)</span></span>
        ${toggle}
      </div>`;
  }
  const path = gitHookPath(site.domain, webhook.token);
  const branch = site.config?.branch ?? "the configured branch";
  const github = /^(?:git@github\.com:|ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|https:\/\/github\.com\/)/i.test(site.config?.remote ?? "");
  const githubSteps = `
    <ol class="git-hook-steps">
      <li>In your GitHub repository, open <strong>Settings → Webhooks → Add webhook</strong>.</li>
      <li>Paste the URL above as the <strong>Payload URL</strong> and set <strong>Content type</strong> to <span class="mono">application/json</span>.</li>
      <li>Keep <strong>Just the push event</strong> and select <strong>Add webhook</strong>.</li>
    </ol>`;
  return `
    <details class="disclosure git-push" id="git-webhook-setup">
      <summary><span class="git-summary-text"><span class="summary-title">Push to deploy</span><span class="hint hook-delivery">${esc(deliveryLine(site))}</span></span>${toggle}</summary>
      <p class="hint">Deploys pushes to <strong>${esc(branch)}</strong>.</p>
      <div class="git-hook-label">Webhook URL</div>
      <div class="key-block">
        ${copyBlock(path, "Webhook URL", {
          id: "git-webhook-url",
          attributes: `data-path="${esc(path)}"`,
          action: `<button class="btn git-webhook-rotate" type="button" title="Rotate URL" aria-label="Rotate URL" onclick="rotateGitWebhook('${esc(site.domain)}')">${ROTATE_ICON}</button>`,
        })}
      </div>
      <div class="hint">Keep this URL private. Anyone with it can deploy this site.</div>
      ${github ? githubSteps : `<details id="git-webhook-github" class="disclosure git-webhook-setup"><summary>GitHub</summary>${githubSteps}</details>`}
      <details id="git-webhook-providers" class="disclosure git-webhook-setup">
        <summary>Other providers &amp; CI</summary>
        <p class="hint">Send a POST request to deploy the configured branch from your CI job or another service.</p>
        ${copyBlock(`curl -X POST ${path}`, "Command", { id: "git-webhook-curl" })}
      </details>
    </details>`;
}

/** The fleet's Last deployment cell, which says why a site needs the operator. */
function deploymentCell(site: GitSiteStatus): string {
  const job = site.lastJob;
  if (!site.siteType) return '<span class="badge state-failed">Unavailable</span><div class="hint">No longer in CloudPanel</div>';
  if (!site.configured) return '<span class="badge state-failed">Unavailable</span><div class="hint">Its settings cannot be read</div>';
  const problem = site.keyMissing ? "Deploy key missing" : job?.state !== "failed" && deliveryRefused(site) ? "Last push not deployed" : "";
  return `${job ? `<span class="badge ${jobStateClass(job.state)}">${esc(stateLabel(job.state))}</span><div class="hint">${relativeTime(job.startedAt || job.createdAt)}</div>`
    : site.commit ? `<span class="hint">None in the last ${JOB_RETENTION_DAYS} days</span>`
    : '<span class="badge">Not deployed</span>'}${problem ? `<div class="git-problem"><span class="badge tone-warn">${problem}</span></div>` : ""}`;
}

/** Why a site needs the operator, or "" when it does not. */
function attention(site: GitSiteStatus): string {
  if (!site.siteType) return "no longer in CloudPanel";
  if (!site.configured) return "its settings cannot be read";
  if (site.lastJob?.state === "failed") return "the last deployment failed";
  if (site.keyMissing) return "its deploy key is missing";
  if (deliveryRefused(site)) return "the last push was not deployed";
  return "";
}

export function fleetView(sites: GitSiteStatus[]): string {
  const available = (site: GitSiteStatus): boolean => site.configured && !!site.siteType && !running(site);
  const needs = sites.flatMap((site) => {
    const why = attention(site);
    return why ? [`${site.domain} (${why})`] : [];
  });

  const row = (site: GitSiteStatus): string => {
    const domain = esc(site.domain);
    const type = site.siteType ? siteTypeLabel(site.siteType) : "";
    const show = [attention(site) ? "attention" : "", running(site) ? "deploying" : "", type ? filterWord("type", type) : ""].filter(Boolean).join(" ");
    return `
      <tr data-domain="${domain}" data-show="${show}" data-sort-attention="${attention(site) ? ATTENTION_RANK.bad : running(site) ? ATTENTION_RANK.info : ATTENTION_RANK.ok}" data-sort-branch="${esc(site.config?.branch ?? "")}"${running(site) ? ` data-job="${esc(site.lastJob!.id)}"` : ""} tabindex="0" aria-selected="false"
        onclick="toggleSiteSelection(event, this)" onkeydown="toggleSiteSelection(event, this)">
        <td class="site-select">
          <input class="site-checkbox" type="checkbox" onchange="paintFleetSelection()" aria-label="Select ${domain}"${available(site) ? "" : " disabled"}>
        </td>
        <td class="site-cell">${domain}
          ${site.config ? `<div class="hint" title="${esc(site.config.remote)}">${esc(repositoryName(site.config.remote))}<span class="git-card-branch">, <span class="visually-hidden">branch </span>${esc(site.config.branch)}</span></div>` : ""}
        </td>
        <td class="type-cell">${esc(type)}</td>
        <td data-label="Branch" class="git-branch">${site.config ? `<span class="mono">${esc(site.config.branch)}</span>` : '<span class="hint">Unknown</span>'}</td>
        <td data-label="Current checkout" class="commit-cell${site.commit ? "" : " git-no-checkout"}">${site.commit
          ? `<span class="mono" title="${esc(site.commit.hash)}">${esc(site.commit.shortHash)}</span><div class="hint">${esc(site.commit.subject)}</div>`
          : '<span class="hint">No checkout yet</span>'}</td>
        <td data-label="Last deployment" class="deployment-cell">${deploymentCell(site)}</td>
        <td class="action-cell"><div class="actions">
          <button class="btn" type="button" onclick="deployGitSite('${esc(site.domain)}')"${available(site) ? "" : " disabled"}>${running(site) ? "Deploying…" : "Deploy"}</button>
          <a class="btn" href="${BASE}/?domain=${encodeURIComponent(site.domain)}">Manage</a>
        </div></td>
      </tr>`;
  };

  const filter = fleetFilterHtml({
    count: sites.length,
    filters: [
      { value: "attention", label: "Needs attention" }, { value: "deploying", label: "Deploying" },
      ...valueFilters("Type", "type", sites.map((site) => site.siteType ? siteTypeLabel(site.siteType) : "")),
    ],
    summary: `${sites.length} sites`,
  });

  return `
    <div class="page-heading">
      <div>
        <h1>Git Deploy</h1>
        <p>Deploy sites from their Git repositories.</p>
      </div>
      ${sites.length ? '<div class="actions"><a class="btn" href="/sites">Connect a site</a></div>' : ""}
    </div>
    ${filter && needs.length ? `<div class="notice" role="status">Needs attention: ${esc(needs.join(", "))}.</div>` : ""}
    <div class="card card-table git-fleet">
      ${
        sites.length === 0
          ? `<div class="git-empty"><h2>Deploy your first site</h2><p>Open a site in CloudPanel, choose the Git tab, and connect your repository.</p><a class="btn btn-primary" href="/sites">Open sites</a></div>`
          : `<div class="card-header toolbar">
        <h2>Configured sites</h2>
        ${FLEET_SELECTION_HTML}
        <button class="btn btn-primary toolbar-end" type="button" data-needs-selection disabled onclick="deployGitSelected()">Deploy selected</button>
      </div>
      ${filter}
      <div class="table-scroll"><table class="fleet-table git-fleet-table">
        <thead><tr>
          <th scope="col" class="site-select"><input type="checkbox" id="select-all" aria-label="Select all sites" onchange="selectAllSites(this.checked)"></th>
          <th scope="col" data-sort="domain">Site</th><th scope="col" data-sort="type">Type</th><th scope="col" data-sort="branch">Branch</th>
          <th scope="col" data-sort="checkout">Current checkout</th><th scope="col" data-sort="attention">Last deployment</th><th scope="col" aria-label="Actions"></th>
        </tr></thead>
        <tbody>${sites.map(row).join("")}</tbody>
      </table></div>
      ${FLEET_FOOTER_HTML}`
      }
    </div>`;
}
