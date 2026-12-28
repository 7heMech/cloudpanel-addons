# WordPress Tools

## Why it is an addon and not a tweak

WordPress Tools groups one-click sign-in, plugins and two-factor sign-in for
new sites, optional CLP Varnish Cache installation, optional MainWP Child
enrollment, and optional server-side WP-Cron.
Unlike [Panel Tweaks](panel-tweaks.md), which alters CloudPanel's UI, this
addon writes inside customer sites. Separating it ensures enabling UI tweaks
never authorizes site writes, and the gateway's fixed verb table refuses
`panel-tweaks sign-in`.

`update` and `repair` still migrate legacy `wp-login.conf` and
`/var/lib/clp-addons/wp-login/` to `wp-tools`, refusing if both directories
hold state and reverting on update rollback; the old name is rejected
everywhere else.

Sign-in works whenever the addon is enabled; Varnish, MainWP, and WP-Cron
automation are separate opt-in policies. Disabling removes the sign-in helper
and MainWP guards from every site, reporting per-site failures without stopping
subsequent sites; it refuses while a WP-Cron switch-off cleanup is still
pending. Maintenance bypasses stay in Maintenance Mode, basic-auth IP allowances
stay in CloudPanel Security, and installed WordPress plugins and WP-Cron jobs
remain owned by WordPress and CloudPanel.

## Varnish installation

Policy and per-site status live in root-owned `0600`
`/var/lib/clp-addons/wp-tools/varnish.json`, written atomically. Disabling
keeps state; deleted domains are pruned on read. Missing state means automation
off; corrupt state surfaces an error instead of reinstalling plugins.

Every 15 minutes repair queues `clp-addons action wp-tools sync` via
`queueAddonPass` outside the global operation lock with a 180-second limit.
Each policy verifies the enable config under its own lock before acting, and
disable holds every policy's lock while removing config. The Varnish timer pass
has a 30-second budget and checks only eligible sites with no record or no seen
plugin; **Check now** and single-site installs run as background jobs and work
even with automation off. Eligibility requires a PHP site with CloudPanel's
`varnish_cache` flag and both `wp-includes` and `wp-content` on disk. Varnish
itself is never enabled by the addon.

Fixed WP-CLI commands run via `runuser` as the resolved site user using the
site's `/usr/bin/php<version>` and preinstalled `/usr/bin/wp` or
`/usr/local/bin/wp`, never through a shell, with minimal PATH, site HOME,
disabled global WP-CLI config, and plugins, themes, and packages skipped. Status
outputs on a marked line so site stdout cannot corrupt parsing.

Multisite networks use `--activate-network`, `--network`, and
`is_plugin_active_for_network`, because the plugin reads one per-site
`~/.varnish-cache/settings.json` shared across the network and purges by host
and cache-tag prefix. Automation installs `clp-varnish-cache` only when absent
and never seen; a persistent `seen` bit prevents reinstallation after manual
removal. Intent saves before execution so an interrupted run requires Retry,
while an outright failure clears intent for the next pass.

A dedicated Varnish lock isolates downloads from sign-in and helper removal.
Passes visit least-recently-checked sites first. Each WP-CLI command has a
60-second `timeout`, followed by a forced root kill to stop detached child
processes holding pipes or locks. Output caps at 64 KiB per stream and errors
truncate to 500 sanitized characters. All Varnish routes stay admin-only.

The page uses `.section-shell` to split Sites, New sites, and Settings, hiding
unconfigured MainWP controls until a Dashboard is picked. A site has nothing to
open: Sign in is in its row, and so is Connect, Install or Activate beside the
state it answers, with the reason of a failure under it. Picking sites only
connects them to MainWP, so Select and the connect buttons are left out while
every site that can be connected is. Mutations repaint from `/api/dashboard`.

A running job's progress sits in the section that starts it, below the control
pressed: each policy's job under its setting on Settings, a batch connection
under the Sites table's head, and a one-site job as **working** on its row. A
line the page has not shown unfolds and a finished one folds away, both skipped
under `prefers-reduced-motion`, so nothing jumps; a reload draws it in place.
Starting a job raises no message, since the line says it runs in the background;
its end does.

## What is in the site

Sites receive one must-use plugin, Hosting Tools: loader
`mu-plugins/hosting-tools.php` and modules `mu-plugins/hosting-tools/sign-in.php`
and, while MainWP is enforced, `guard.php`, plus one-time secret `token.php`.
All site-file writes and deletes run as the site user via `runuser` or the
MainWP adapter, never as root, preventing symlink attacks.

WordPress auto-loads only top-level PHP files in `mu-plugins`, so the loader
includes only `sign-in.php` and `guard.php` by name. Direct HTTP requests to
the loader or modules exit immediately, and `token.php` prints nothing. The
loader is removed with the last module only if `hosting-tools` is empty and
`hosting-tools.php` is still our regular loader file. Writing or removing
modules also cleans legacy `clp-addons-login.php`, `clp-addons/`, and
`clp-addons-mainwp.php`.

Must-use loading ensures the helper cannot be deactivated by site owners and
runs before redirect plugins. `sign-in.php` returns immediately when no secret
exists. `token.php` holds only the token's SHA-256, expires after one minute,
and is unlinked before comparison so failed attempts spend it.

The browser posts the token in a POST body to `/wp-login.php` rather than a
query string or root path, keeping secrets out of access logs and history and
bypassing front-end root redirects. The popup opens synchronously inside the
click handler to avoid popup blockers. On the addon's page, a per-site sign-in
endpoint relaxes `form-action` CSP to that site's HTTPS origin alone, keeping
response headers bounded regardless of site count. Both addon and panel links
clear `window.opener` before submitting. Sign-in targets the first WordPress
administrator by user ID, refusing sites missing `wp-includes` or `wp-content`.

## A site in maintenance

Because Maintenance Mode intercepts in Nginx before WordPress runs, sign-in
checks Maintenance Mode's flag and bypass files against the client IP first. If
blocked, no secret is minted; admins are offered a second-click confirmation to
add their IP as a site bypass, minting the secret before writing the bypass so
failed sign-ins leave no bypass behind. Root refuses `--add-bypass` with
`--as-user`; non-admins see a maintenance message. An IPv4 panel session versus
IPv6 site connection still blocks as with manual bypasses. See
[Maintenance Mode](maintenance.md).

## A site protected by basic authentication

CloudPanel's `basic_auth` table determines whether `is_active` and
`whitelisted_ips` block the client IP; passwords are never read. Matching
mirrors Nginx IPv4/IPv6 host and CIDR semantics, normalizing IPv4-mapped IPv6
request addresses to dotted IPv4 while refusing mapped entries as IPv4
allowances until an admin approves an IPv4 entry.

Blocked admins receive a separate confirmation warning that the allowance opens
the whole site for everyone sharing that IP, covering both `/wp-login.php` and
`/wp-admin/`, and noting IP spoofing and Cloudflare limits. Root refuses
`--allow-basic-auth` with `--as-user` or without a request IP; maintenance and
basic-auth gates require independent consent.

Acceptance updates the SQLite allowlist and exactly one standard CloudPanel
`satisfy any` / `allow` / `deny all` / basic-auth block, parsed via
`lib/nginx-config.ts`. Customized blocks, extra access rules, unknown includes,
and CloudPanel's Cloudflare IP include in the same server are refused before
offering the bypass, since `satisfy any` would let them bypass authentication.
Locations whose only access rule is `deny all`, such as `.git` and
`xmlrpc.php`, are accepted and given `satisfy all;` so basic-auth credentials
cannot bypass them. The site's own Varnish include from
[System Tweaks](system-tweaks.md) counts as known; another site's does not. Only root-owned regular vhosts not writable by others may
be replaced atomically, preserving mode and ownership.

Disable removes helpers and then config under the sign-in lock, and sign-in
refuses once config is gone. The sign-in lock waits up to 5 seconds; site-user
minting times out at 10 seconds before the SQLite write transaction; DB waits
cap at 1 second, after up to 30 seconds for another addon's Nginx change.
`lib/nginx-transaction.ts` validates and reloads Nginx before committing, killing commands after 2 seconds and waiting up to 3 seconds via
`/run/nginx.pid` and `/proc` for worker generation handoff. Failures restore
the vhost before releasing the SQLite write lock, roll back the DB, and wait
for the restored workers if reload ran, all within the 60-second gateway limit.

### Native real-IP limits

CloudPanel's stock `set_real_ip_from 0.0.0.0/0` with `X-Real-IP` allows anyone
who knows an allowed IP to spoof it, and Cloudflare-proxied sites see the edge
IP unless real-IP trust is configured. Sign-in preserves native behavior and
warns in its confirmation; [System Tweaks](system-tweaks.md#forged-visitor-ips)
narrows global trust by default.

## Two answers to "which sites are WordPress"

The addon page checks disk for `wp-includes` and `wp-content`, matching sign-in
and covering WordPress under Generic PHP templates. CloudPanel Twig injections
cannot inspect disk, so they test the `application` column for WordPress-family
templates and let the root action reject non-WordPress sites.

## Every role that can see the site

Sign-in links are available to any role that can open a site in CloudPanel:
`ROLE_USER` sees only `user_sites`, while `ROLE_SITE_MANAGER` and `ROLE_ADMIN`
see all sites. The manager passes `--as-user` for non-admins, and root checks
site ownership and rejects deactivated accounts directly against CloudPanel's
database because sessions outlive deactivation. Because injected links run on
panel pages where non-admins hold no addon CSRF cookie, the script fetches
`GET /api/session` on demand when no token is present.

## Where the links go

On CloudPanel's Sites page, one Twig snippet per row inserts the sign-in link
before Manage, carrying `clp-addons-row-action` from `lib/row-actions.ts` for
Panel Tweaks' row menu, while a separate script above the table binds one
delegated document listener so row filtering never breaks it.

On site pages, `Frontend/Site/Partial/site-info.html.twig` injects a hidden
sign-in link on every PHP site. Because site pages lack `application` in Twig,
the script queries `GET /api/site-kind` for the caller's site and swaps out
CloudPanel's domain link only when WordPress is detected, leaving modifier
clicks to open the site normally. The **Sign in from the domain** switch,
stored in root-owned `0600` `/var/lib/clp-addons/wp-tools/domain-link.json`
and defaulting to on, reconciles templates to show a separate WP Login link
when off. All injections set `required: false` so panel markup
changes never block the addon.

## MainWP enrollment

The Dashboard is either a WordPress site on this server or "on another server".
Child and Dashboard operations run as their respective site users via WP-CLI,
invoking fixed adapter `mainwp.php` via `wp eval` with JSON on stdin and marked
output lines. Fixed error codes prevent arbitrary site stdout from reaching UI
or logs. Registration uses MainWP's `rest_api_add_site` with a 20-second
request timeout and SSL certificate verification enabled.

Connecting uses the child's first admin, sets a random Security ID, and
temporarily disables that admin's connection password requirement, journaling
the previous setting first and restoring it in `finally` or at the start of the
next pass after a crash even with automation off. Successful recovery journals
as `restored` so an unreachable Dashboard never blocks disable. Existing
Dashboard records reconnect in place to preserve ID, groups, tags, and client.

Before modifying a site, the Dashboard user probes the child's HTTPS URL with
cert verification, no redirects, a 5-second timeout, and a 1 KiB limit.
Anything outside 200-399 stays Waiting for HTTPS without setting `seen` or a
claim; maintenance pages and Cloudflare-only rules also block readiness.

Root-owned `0600` `/var/lib/clp-addons/wp-tools/mainwp.json` stores policy,
per-site status, `seen`, separate plugin/connection ownership, pre-change
snapshots, transient Security ID, Dashboard record ID/key fingerprint, and
step phases written ahead of each mutation; the UI receives a redacted view.
Connected means child and Dashboard public-key fingerprints match.

**Local Dashboard enforcement.** Starting WordPress on every site each time
would keep a server busy for nothing, so a timer pass asks the Dashboard once,
per 64 sites, for the keys of the connected ones, and compares the inode, size and
change time of each one's guard, loader and main Child file. It visits a site
when either differs or a file is not in its usual place (a moved plugins folder),
after an update brought another guard, and at least every 6 hours for what only
the site's own database or the Child's other files hold. The files are read
before a visit looks at the site, so a change during it brings another visit, as
do the addon's own writes. No file watcher does this: the guard already keeps
administrators from disconnecting, and a removal in the Dashboard leaves no file
to watch.

The first question covers the sites to visit in any case. Another is asked only
when one as slow as the last fits in half the pass, so that visits keep the
rest; the next pass goes on with the sites not asked about, so with a slow
Dashboard a removal can take several passes to notice. An unusable Dashboard
leaves the status of connected sites that need no visit alone, and is reported
once if no site is visited. A visited site it gave no answer for turns into an
error. Every other site is visited on every pass.

On a visit, automation enforces membership:
installing the Child plugin and connecting it run as successive steps (recording
partial state for recovery rather than rolling back plugin installation),
drifting or foreign-connected children disconnect and reconnect here, and failed
takeovers attempt best-effort restoration of the prior connection (ignoring
`give-back` errors, so operators should verify the Child after a failed
takeover). Enabling enforcement or picking a Dashboard with it on requires
confirmation. Readbacks showing no change and no Dashboard record release the
claim for retry; partial claims resume or roll back unrecorded registrations.

Connected sites receive Hosting Tools' `guard.php` as the site user to hide
MainWP Child from Plugins, block `deactivate_plugin`, hide its settings page,
and drop Disconnect posts without affecting WP-CLI or Dashboard requests. Sites
relocating `mu-plugins` in `wp-config.php` report an error instead. Keeping the
guard beside the regular plugin allows Dashboard-driven plugin updates. Passes
verify guard/loader digests while enforcing, repairing missing loaders or
legacy guards even if the Dashboard is offline, and remove guards once
enforcement stops.

**Cleanup.** Taken-over connections stay disconnected rather than reverting to
foreign Dashboards, and reconnected operator Dashboard records are kept.
Cleanup touches a child only if its key matches the recorded key, came from our
Security ID, or is absent; newly operator-connected children are only
forgotten. For addon-installed plugins, cleanup clears `seen` first so
re-enabling automation can reinstall, then deletes the plugin and restores
`mainwp_*`/`wp_mainwp_*` options, transients, cron events, tables, and uploads
to snapshot. For preexisting plugins, it restores only connection options,
Security ID, activation, and admin metadata. Owned Dashboard records are
removed directly in MainWP's DB with their key file, cookie jar, backup rows,
and request logs, retiring records for later deletion if the Dashboard is
offline; unconfirmed enrollments wait for the Dashboard.

**Remote Dashboard.** Automation installs MainWP Child on unseen sites and
leaves it inactive so it does not auto-deactivate after its 20-minute
`mainwp_child_ttl_active_unconnected_site` timeout. Manual row action clears
`mainwp_child_lasttime_not_connected` and activates it without setting a
Security ID or touching password requirements. Switching from a local Dashboard
to remote requires cleanup first.

**Locking and batching.** MainWP holds its own lock; disabling takes
MainWP's lock before the sign-in lock so guard writes never race helper
removal. Timer passes run for 25 seconds, giving started enrollments up to a
minute, querying at most 64 sites per Dashboard batch; jobs process full fleets
in 64-site batches. Batch connect covers local Dashboards only, running
independent per-site claims and skipping multisite networks. Disabling leaves
connections intact, removes guards, and refuses only while an interrupted
enrollment still holds a relaxed password requirement or state is unreadable.

## Background jobs

Checks, single-site actions, batch connections, and MainWP cleanup run as
background jobs via `start --task=<task>` launching transient unit
`clp-addons action wp-tools run --job <id>` with a one-hour `RuntimeMaxSec`,
stopping new sites five minutes early. `run` is omitted from `WP_TOOLS_VERBS`
web access so only the transient unit calls it.

Each policy allows one concurrent job under its own lock, waiting up to four
minutes for a timer pass to finish and holding the policy lock throughout while
leaving sign-in and the other policy usable. New-site plugin jobs run
independently per site without policy locks. Runners report per-site progress
through `runSiteJob` in [Platform integration](platform.md), and repair
prunes records older than seven days and fails orphaned jobs.

## Plugins for a new site

CloudPanel's New WordPress Site form gains a Plugins row for WordPress.org
searches and admin ZIP uploads, with per-plugin activation toggles. It runs
only for form-created sites, never `clpctl`. While Varnish or MainWP automation
is active, `clp-varnish-cache` and `mainwp-child` show as **Automatic** and
root refuses them in choices and defaults so each plugin has one owner.

### Recorded before the site exists

Injected unnamed inputs avoid Symfony rejection. Submitting intercepts the form
to call `POST /api/new-site` first, halting creation if recording fails. The
choice launches a background job immediately because CloudPanel creates the
site and installs WordPress in one request. The job polls every 3 seconds: up
to 10 minutes for the DB row, then 10 minutes for `wp-includes`, `wp-content`,
and `wp core is-installed`.

`new-site` refuses existing domains, and the job refuses sites without
`created_at` or created more than two minutes before the choice so restored
sites cannot be hijacked. Resubmitting after a CloudPanel form error supersedes
waiting jobs for the same domain and transfers uploads only after validation
passes; submitting zero plugins still calls `new-site` to supersede and delete
uploads. Superseding and starting installation share one lock. Abandoned forms
finish as unlisted `not-created` jobs and delete their uploads.

### Installing

WordPress.org plugins install before uploaded ZIPs so add-ons find base plugins
active; zips from the server's default come between them. Preexisting folders are kept and activated if requested. Root fetches
`api.wordpress.org` `plugin_information`, requires `download_link` to match
`https://downloads.wordpress.org/plugin/<name>.zip` with no redirects and a
64 MiB cap, enforces slug regex `^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$`, and
verifies the ZIP unpacks into the slug folder. The site user writes the ZIP via
stdin into `mktemp -d`, installs with `--activate` or `--activate-network`,
removes the temp dir, and confirms via `wp eval`.

### Search and icons

The manager calls `query_plugins` with icons and keeps one only as an
`https://ps.w.org/<slug>/assets/icon…` URL for that slug. The browser loads it
directly, with `no-referrer`: the WP Tools page's CSP adds `img-src
https://ps.w.org` and nothing else, and CloudPanel's form page sets no CSP.
The viewer's IP reaches WordPress.org's asset host. A manager-side proxy would
avoid that but fails on IPv6-only servers, because `ps.w.org` has no AAAA
record. A default plugin keeps the icon it was added with, checked the same
way when saved and read; one saved without, and an uploaded zip, show a
placeholder, as does an icon that fails to load.

### Uploads

Browsers upload up to 32 MiB to the manager, forwarded to root in ordered
704 KiB base64 chunks under the 1 MiB gateway cap into root-only
`/var/lib/clp-addons/wp-tools/uploads/<id>/`, max 20 not yet claimed by a job. Unclaimed
uploads expire after 6 hours, claimed ones after 2 days via repair upkeep, and
finished jobs delete theirs immediately.

Root validates the ZIP central directory in memory without extracting: no
ZIP64, split, or encrypted archives; stored or deflated only; no absolute,
drive, backslash, control-char, `.`, or `..` paths; no duplicate names,
symlinks, or special files; local header name matches central directory; max
30,000 entries and 256 MiB uncompressed; all entries outside `__MACOSX` under
one plain folder `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$` containing a top-level PHP
file with `Plugin Name:` in its first 8 KiB. Only those 8 KiB are inflated.

### Where the result shows

`wordpress-installed.html.twig` polls `new-site-status` for the session-stored
job ID matching the domain, displaying a panel flash-style summary. The WP
Tools page lists running jobs and the 10 latest results over seven days. Max 20
plugins per site. `start` rejects `new-site-plugins` so jobs come only from
validated `new-site` calls.

### Who may choose

`ROLE_ADMIN` always has the picker and ZIP uploads; `ROLE_SITE_MANAGER` gets
WordPress.org search and the server's default plugins only when **Site managers choose plugins for new sites**
is enabled in root-owned `0600`
`/var/lib/clp-addons/wp-tools/new-site-access.json`, which triggers template
reconciliation because Twig gates the markup. ZIP uploads remain admin-only.

Routes `GET /api/plugin-search`, `POST /api/new-site`, and
`GET /api/new-site-status` live in `selfScopedRoutes`; WP Tools is never in
`DELEGATED_ADDONS`. Root verifies the switch and an active `ROLE_SITE_MANAGER`
account in CloudPanel's database, never trusting session state alone. Site
managers cannot upload ZIPs, can supersede only their own waiting jobs, and
their jobs wait for a new `AUTOINCREMENT` `SITE_WORDPRESS_CREATE` event log row
naming their account before installing, preventing race hijacks on freed
domains. `new-site-status` hides other users' jobs and omits upload IDs and
logs for all callers. `ROLE_USER` is rejected everywhere.

### Defaults

Server defaults live on the **New sites** tab, and permitted accounts can save
or reset per-account defaults from the New WordPress Site form, up to 20 plugins
each. Stored in root-owned `0600`
`/var/lib/clp-addons/wp-tools/plugin-defaults.json` with accounts as a list to
avoid `__proto__` collisions. Account default routes `GET` and
`POST /api/my-new-site-defaults` are `own-account` verbs whose caller comes
from the gateway's session check, verified active in SQLite. Repair prunes
deleted accounts' defaults unless the panel lists zero accounts. Defaults naming
plugins later claimed by automation render as **Automatic** and are omitted from
recorded choices and subsequent saves.

A server default may be a ZIP. Saving links the finished upload into root-only
`/var/lib/clp-addons/wp-tools/default-plugins/<upload id>.zip` and records the
folder and name root read from it, never the browser's. Browsers name one only
by that id, in `new-site --defaults`, which root looks up in the server's list
alone, so site managers may use one without being able to add one. Each job gets
its own hard link as a claimed upload, so replacing or removing the default
cannot break a waiting job and waiting jobs take no space. An account's default may keep a ZIP the server has; it
follows a replacement and drops a removal. ZIPs no default names are deleted
after a successful save and by repair. ZIP defaults do not update themselves.

### Two-factor sign-in for new sites

When **Two-factor sign-in for new sites** is enabled, the Plugins row gains a
ticked checkbox that rides on the same job, permission checks, and 20-plugin
cap (even with no other plugins selected). The plan adds and activates the
WordPress.org `two-factor` plugin so no custom auth code lives in customer
sites and 2FA survives addon removal.

Root generates the 160-bit TOTP secret on `new-site --two-factor-user`, returns
the secret, `otpauth://` URI, and QR module rows (from `qr.ts`, always byte mode
at level M) to the submitting browser once, and stores the secret in the
root-only `0600` job record until the job ends. Start failure (`queueJob`
`secrets`), normal completion, and stuck-job pruning (`pruneWpJobs`) all scrub
the secret (leaving only `{ user }`). The browser keeps the setup in
`sessionStorage`, blocks submission and clears the waiting server job if storage
fails, shows the code only after the job reports `status: "on"`, and scrubs
`twoFactor` on `pagehide` once displayed. WP-CLI receives the secret on stdin
(with `sensitive: true`), runs with `--skip-plugins`, writes
`_two_factor_totp_key`, `_two_factor_enabled_providers`, and
`_two_factor_provider` only for an administrator, and reads all three back
before returning `ok`. Job views and `new-site-status` never expose the secret.

**Password manager** (`none` or `bitwarden`, stored alongside `siteManagers` in
`new-site-access.json`) controls whether the landing page offers a client-side
Bitwarden JSON import built from CloudPanel's `siteCredentials` (`match: 1`
Host entries for the domain and `www.`, plus `otpauth://` when 2FA is on).
**WP Login** bypasses 2FA via direct session cookies, preventing lockouts.

## New sites

New sites trigger checks without waiting for the 15-minute pass via four
signals:

1. `newSites` runs when CloudPanel commits the site row, as described in
   [Platform integration](platform.md#new-sites), adding the domain to the
   pending list.
2. `resumePending` wakes on panel DB writes while CloudPanel installs WordPress
   as root in the same request.
3. `certificates` wakes when CloudPanel writes
   `/etc/nginx/ssl-certificates/<domain>.crt`, enabling MainWP HTTPS checks.
4. Finished WP Tools jobs re-check pending sites waiting behind them.

WordPress is ready once `wp-config.php` is owned by the site user's UID,
checked by a single `stat`, because CloudPanel writes it as root before running
`chown -R` after `wp core install`. Non-WordPress sites drop off immediately;
failed installs age out after one hour.

Root-owned `0600` `/var/lib/clp-addons/wp-tools/new-sites.json` tracks known
and pending domains; initial seeding records existing domains so enabling or
upgrading never treats existing sites as new, and an empty panel read is
ignored. Each wake queues targeted `varnish-check` or `mainwp-check` jobs with
`--domains` once WordPress is ready and both vhost and cert exist, recording
readiness state including cert mtime/size so MainWP re-runs when a real cert
replaces the self-signed placeholder while still trying once on self-signed
sites behind Cloudflare. Active policy jobs defer marking a site tried until
the job finishes. Watchers, job ends, and repair share one new-sites lock, and
idle wakes cost a single state-file read.

## WP-Cron from the server

WordPress triggers WP-Cron on PHP page loads, which Varnish, basic auth, and
maintenance pages skip. CloudPanel's WordPress installer sets neither
`DISABLE_WP_CRON` nor a cron job.

The addon adds a CloudPanel `cron_job` row and rewrites `/etc/cron.d/<user>` in
CloudPanel's `updateUserCrontab` format (`MAILTO=""`, rows newest first,
trailing newline, root-owned `0644`) inside one `IMMEDIATE` transaction. Using
CloudPanel's table keeps the job visible in the panel and lets it survive
disabling WordPress Tools (the switch removes it; disabling refuses while a
switch-off cleanup is pending). Because CloudPanel writes crontabs outside any
lock the addon holds, subsequent passes re-sync drift when the addon owns a
row; CloudPanel's edit form rejects commands containing `clp`, `root`,
`ubuntu`, or `www-data`, so those schedules cannot be edited in the panel.

The command is `sleep <0-59>; flock -no ~ nice -n 10 /usr/bin/php<version>
<wp-cli> --path=<root> --url=https://<domain> cron event run --due-now --quiet`
as the site user, with minute `N-59/5` and the seconds hashed from the domain,
so sites do not start together. WP-CLI ignores WordPress's cron lock, so
`flock` skips a run while the last one is going; it holds the home directory
itself, which leaves no file, and `-o` frees it when WP-CLI ends even if a
plugin left a process running. The command without that start, as the first
release candidates of 2.2.0 wrote it, still counts as ours and is brought up to date in place. Invalid paths or hostnames are refused
rather than shell-quoted. Because root writes every row for the site, schedule
fields must match `[0-9A-Za-z*,/-]{1,16}` and commands cannot contain
`[\x00\n\x0b\x0c]`. `/etc/cron.d/<user>` is replaced only when it is a
root-owned regular file whose non-`MAILTO=""` lines all match known `cron_job`
rows or our own command, preserving hand-added lines and package crontabs
(`php`, `clp-addons*`). Inside the transaction the site must still match its
id, domain, and unique user; failed commits restore the previous file.

A pass first reads every site's rows and crontab without a lock, and opens the
transaction only for sites where something differs.

`/var/lib/clp-addons/wp-tools/wp-cron.json` (`0600`) tracks the switch and each
site's status, row id, and constant ownership. The command follows PHP upgrades
and sibling `root_directory` renames under the same `htdocs` parent while
keeping panel-edited schedules. Any other row running `wp-cron.php` or `cron
event run` for the site's folder or domain (including our row with an edited
URL or subfolder path) counts as the site's own job, omitting or removing ours;
subfolder installs do not count.

Setup checks `is_multisite()` and `DISABLE_WP_CRON` via marked `wp eval`, skips
multisite networks, writes the row before setting `DISABLE_WP_CRON` as the site
user, and requires at least 10 seconds of pass budget before touching
`wp-config.php` so WP-CLI is not killed mid-write. Sites that later stop being
WordPress or become multisite keep their job until switch-off. On switch-off,
`DISABLE_WP_CRON` comes out first (for any site losing our job, including
Stager clones; for own-job sites only if the addon set it), then the row.
Passes run under `wp-cron.lock` with a 45-second budget; unreadable state stops
the pass. The switch and `wp-cron-settings` verb are admin-only.
