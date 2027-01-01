# Platform integration

## One manager process

The compiled `clp-addons` binary bundles the CLI, manager, and all addons.
`clp-addons serve` runs as the locked `clp-addons` account and serves enabled
addons from `/run/clp-addons/manager.sock`. It refuses to start outside its
systemd unit's cgroup or as another account, because starting it by hand would
replace the live socket with one the auth gateway rejects. `status` reports a
socket the account does not own, and `repair` restarts the manager to fix it. A
config file under `/etc/clp-addons/` enables an addon; disabling removes that
file and keeps the addon's state.

CloudPanel's master Nginx vhost proxies `/addons/` to the manager socket,
reusing the existing `cloudpanel` session with no separate site, hostname, or
login. The manager sets Bun's `idleTimeout: 0` because Bun's 10-second default
drops handlers waiting on long gateway calls such as DNS checks or plans;
Nginx's one-hour read timeout and per-call gateway deadlines bound requests
instead.

`manager/` mirrors an addon's layout: `server.ts` owns the socket, request
gate, and mount dispatch; `index.ts`, `service.ts`, and `views.ts` serve the
Addons page; `action.ts` runs root verbs; and `cli/index.ts` delegates enable,
disable, update, and reconcile commands to it.

The Addons page splits into Enabled and Available, each by name with the
recommended addon first in Available, with word-matching search.
The header's [Addons menu](#shared-interface) leads to our own pages. **Access**, at
`/addons/access`, is where administrators manage role defaults, per-user
overrides, effective-access inspection, and read-only site previews at
`/addons/access/preview` for the five delegatable site addons. The menu has it
only while one of the five is on, since grants have no effect otherwise, and on
the Access pages themselves; the page keeps its address and every grant. The
manager looks for the five config files as it draws the menu, through
`accessInUse` in `lib/request-user.ts`, with no root call. A repaint after an
enable or disable, and Setup's answers, show or hide it there without a reload.
Non-administrators never get an `Addons` link in the panel header. DNS, Git,
Maintenance, and Staging appear as site tabs inside CloudPanel's
`/site/<domain>/...` pages; Instatic CMS opens its owned-sites list at
`/addons/instatic/`.

### Release notices

An addon's `added` release and `changed` entries name the stable release they
ship in, such as `2.5.0`, never an rc. A notice is pending when its release is
newer than tracking start and at most the installed release's stable line, so
`2.5.0-rc.3` shows `2.5.0` notices. Unread `added` marks an addon New and
covers `changed`; unread `changed` entries are listed newest first. An addon has
one short sentence for a whole release, its key parts only, and older ones stay,
so an update that skips releases shows one sentence for each. Details and steps are in the release notes and the addon's guide. Only System
Tweaks sets `recommended`, shown while it is disabled.

Tracking starts at `manager/news-since` in the state directory, written once on
first update with the replaced release, on `install --local` with the
manifest's release, or on fresh install with the installed stable line. A
missing file shows all notices up to the installed line; later updates leave
the file untouched, and a rollback restores it.

Read state is shared per server in `manager/news-seen.json` via the
`mark-news-seen` verb, keyed as `<addon>@<release>` for New and
`<addon>@<release>#<hash>` for Changed so later notes added to the same release
or reworded notes still appear. Reads ignore out-of-range keys and writes prune
obsolete ones. On the Addons page an enabled addon with unread notes has a small
Updated tag beside its name, or New, and pressing it puts them in
the description's place, or under the name on a phone; pressed again, it closes them and is gone. Opening marks them read for every administrator, through a guarded
POST that names the addon; opening the page or the addon does not, a link to the
notes themselves, as in an update's pop-up, does. **Mark all
read** at the right of Enabled or Available marks everything unread in that group, which
is also the only way to be rid of New on an addon that is off. Read notes stay until the page
is left or drawn anew, as it is when a job ends. A new addon without notes is
read by opening it. Enabling an addon that was off, in the panel or with
`clp-addons`, also marks its notices read, and only its own: what changed before
it was in use here is no news. If that fails, the enable only warns. An addon an
update enables by itself keeps its notices unread, since they say why it is on. A
new addon's unread `changed` notes are listed too. An addon that is off shows New
at most, never notes, and only on the minor release it came in, so one added in
2.5.0 is new until 2.6.0. Only enabled addons' notices light [the Addons
badge](#setup-checklist).

The Updates page lists every notice of the newest release that has any, up to
the installed one, whether or not it was read, from `releaseChanges` in
`addons/catalog.ts`. Each addon is one row with its sentence, so a note read once can be
found again.

### Addresses with no page

For an administrator's browser, one that accepts `text/html`, the address of an
addon that is off redirects to the Addons page with that addon highlighted and
picked, one click from enabled, and any other is a Page not found, under an addon that is on too.
Scripts still read `{"ok":false,"error":"not found"}`, and the gate answers
everyone else first.

## One catalog, compiled in

`addons/catalog.ts` declares the explicit list of compiled-in addons rather
than scanning disk, because a single binary cannot trust what files happen to
exist. Privileged verbs live in `ADDON_VERBS` in `lib/gateway-protocol.ts`, and
lazy CLI entry points live in `cli/addon-dispatch.ts`. Each
`addons/<name>/addon.ts` defines its metadata, injection targets, units,
handler, action, non-admin or pre-gate routes, and repair upkeep.
`addonConfigFile` and `addonStateDir` in `lib/paths.ts` derive paths from the
addon name so definitions cannot diverge from provisioning.

Generic platform hooks declared in `addon.ts`:

- `commands`: top-level CLI commands owned by the addon, with optional `help`
  lines.
- `panelBlock`: marked block in a CloudPanel-owned file, added while enabled
  and stripped otherwise by install, update, repair, toggles, and
  self-uninstall, with a `status` row.
- `anchors`: work `repair --anchors-only` runs when CloudPanel rewrites a
  watched file.
- `conffiles`: dpkg conffile edits `apt-hook pre` releases before unattended
  upgrades.
- `withdraw`: disable logic run under the addon's own locks.
- `stateDirMode`: alternate mode when external services must reach the state
  directory.

Repair upkeep runs inside repair's operation lock and must stay short. Work
waiting on the network or site code uses `queueAddonPass`, which spawns a
bounded transient unit for `clp-addons action <addon> <verb>` and skips if the
previous pass is still running.

Each addon's `verbs.ts` has zero runtime imports (type-only imports are erased
at build time) so the root gateway can load its allowlist without importing
addon code, about 11 MB in a process that always runs. What the gateway looks after
between two checks is in `cli/gateway-watches.ts`, and comes from a small file of the
addon for the same reason; it must not block, and starts a check instead of doing its
work. The gateway allowlist, action verb types, typed service calls, and
manager caller checks all come from `verbs.ts`. See the
[Addon API reference](../addon-api.md) for the authoring helpers.
Tests verify every action dispatcher matches its verb table, and
`tests/__snapshots__/test-web-verbs.test.ts.snap` tracks every web-reachable
verb and caller rule in review.

The manager and auth gateway are dispatched before the catalog because they
have no enable config, mount path, or toggleable state.

## Where code lives

Imports point one way, enforced by `tests/test-addon-catalog.test.ts`:

- `cli/`: commands, install, update, repair, toggles, and platform reconcilers.
  Imported only by itself and the binary entry point.
- `manager/`: the manager process, laid out like an addon. Never imports
  `cli/`.
- `addons/<name>/`: individual addons listed in `addons/catalog.ts`. Imports
  `lib/` and other addons' exported functions, never `cli/` or `manager/`.
- `lib/`: shared paths, action protocol, command runner, file locks, panel
  database, Nginx and job helpers, shared Cloudflare modules in
  `lib/cloudflare/` covering the API client, token scopes, access parser, edge
  defaults, connect dialog, and root-owned connection store, addon types, and
  UI pieces. Imports only `lib/`, plus the zero-import `verbs.ts` tables in
  `addons/` and `manager/verbs.ts`.

## The CLI

Running `clp-addons` with no arguments in a root terminal opens an interactive
menu that drives the same enable, disable, status, repair, and update paths as
the Addons page. Without a terminal or root, it prints a plain overview. `help`
lists operator commands only, omitting `action` and internal commands started
by systemd, Postfix, or the terminal action: `serve`, `smtp-submit`, and
`terminal-pty`.

`cli/index.ts` and `cli/addon-dispatch.ts` lazy-load each command and addon
action on demand so `--version`, `help`, and gateway `action` calls avoid
evaluating the catalog and manager. `tests/test-addon-catalog.test.ts` checks
dispatch tables against `ADDONS`.

Replies and diagnostics are written by `lib/stdio.ts`, straight to the file
descriptor and in full: it goes on after a short write, waits for a full
non-blocking pipe, and ignores a reader or terminal that has gone, as
`console.*` does.
`process.stdout.write` would lose what a slow reader had not taken when the
process exits, and naming a standard stream at all costs the binary
[Node's tty modules](releases.md#toolchain). Whether a descriptor is a terminal
comes from `isatty` and its width from `ioctl`, through `bun:ffi`, asked only of
a character device.

`paint` in `lib/log.ts` colors only text for a terminal, honoring `NO_COLOR`,
`TERM=dumb` and a missing `TERM`, so pipes, journald and job logs stay plain
even under `FORCE_COLOR`. The menu reads one key at a time with the terminal in
raw mode through `stty`, and gives it back, as it was, before each command it
runs and when it ends.

## Enable and disable apply a delta

Toggling an addon writes or removes its config file, creates its state
directory on enable, rewrites changed managed unit files, and starts only newly
created units. It skips service-user creation and auth-helper probes. `enable`
falls back to full install if unit files, the service user, a running manager,
or the armed reconcile timer are missing, preventing a delta from running on
top of a half-finished bootstrap.

An addon that changes the server the moment it is enabled declares what it
changes in `enabling`, in a few short sentences. `enableNotice` in
`lib/addon-changes.ts` puts them together with what enabling would install
(Postfix, when its service has no unit file), with Site Managers'
access where they start with Site Write, and with root's lock, if the addon is
locked. The Addons page asks once with all of it, for every addon picked that
has something to say; `clp-addons
enable`, the menu, the installer and a panel job's output print it before
anything changes and never wait, since scripts run them. With nothing to say,
the page enables without asking. A test requires `enabling` from every addon
with an `activate` or `repair` hook, a `panelBlock` or a required unit, or a
stated reason why it needs none.

`disabling` declares what disabling leaves on the server, stops or sets back,
and how to remove what stays first. `disableLines` adds what is true of every
addon: its settings are kept and its additions to CloudPanel's pages go. The
Addons page asks with it and `clp-addons disable` prints it. A test requires it
from every addon but Panel Tweaks, whose additions to those pages are all it
has.

What `log.warn`, `log.err` and a `[addon] WARN:` diagnostic say while a panel job
enables or disables an addon is kept in the job's record, up to 32 KB, and the
Addons page lists it in a notice, or under the reasons if any addon failed,
until someone dismisses it in their browser or a newer job replaces it: a
Cloudflare Tunnel left running, or a port that could not be opened again.

A managed unit file is rewritten if its content differs or if the path is not a
plain `0644` file, catching symlinks or group-writable files for units that run
as root. `systemctl daemon-reload` runs only when a managed definition changed.
Watchers an addon adds are enabled with `--no-reload` before it: enabled after
it, they would have systemd on Ubuntu 24.04 and Debian 13 warn that every unit on
the server changed on disk until the next reload.
Templates are reconciled only for addons declaring injection targets, and the
Twig cache is purged only when markup changes. Panel identity is written when
the enabled set becomes non-empty and removed when empty.

A first enable that fails before the addon's `activate` is taken back, so the
addon is not left enabled by its config file alone. One whose `activate` fails
stays enabled, so what it changed on the server is still shown, repaired and
withdrawn by a disable. A disable that cannot remove the addon's CloudPanel
Nginx block finishes everything else, then fails and names `repair`.
`clp-addons repair <addon>` limits only the addon's own config, backup and
repair work, since accounts, units, templates and Nginx files are shared, and
refuses an addon that is not enabled.

The manager reads enabled config files per request, so toggling needs no
manager restart; `daemon-reload` updates the manager unit's dependencies and
environment for its next start. Repair handles drift recovery.

## One operation at a time

`install`, `enable`, `disable`, `repair`, `update`, `self-uninstall`, and panel
template reconciliation serialize on `/run/lock/clp-addons/operation.lock` so
concurrent shells, panel jobs, path units, and timers do not clobber shared
files.

Because `/run/lock` is world-writable and cleared on reboot, any directory at
`/run/lock/clp-addons` not owned by root or writable by others is renamed aside
and recreated `0700` before opening a lock. Lock files open with `O_NOFOLLOW`,
and a conffiles flag not owned by root is ignored.

Only top-level entry points take the lock. Nested calls and
`CLP_ADDONS_IN_OPERATION` re-execs such as the update handoff inherit their
caller's lock. The lock file records the holder's operation and start time for
timeout diagnostics. Wait limits are generous to cover package installs; live
panel template reconciliation caps at 15 seconds.

The manager takes a short `manager.lock` when writing a job record so a second
click follows the active job instead of starting another. The Addons page then
says that its own addons have not started, and keeps them picked.

### Several addons in one job

`POST /addons/api/addons/enable` and `disable` take a list of catalog names, each
once, and start one job. The names go to root as repeated `--addon=<name>`
arguments, the form the gateway's lock and step-up checks read in full, so one
locked addon refuses the whole list and one lockable addon among those to disable
asks for the second factor. Root checks names, duplicates and locks again before
it records the job, and each addon's lock again as its turn comes, once more
under the operation lock, which `clp-addons lock` takes too.

The job runs the same enable or disable as `clp-addons` for one addon after
another, each under its own operation lock, in catalog order. When enabling,
addons that must install Postfix come last, so the quick ones do not
wait for a download. A failure does not stop the addons after it: the record
keeps each addon's state and reason, and the job ends `done`, `partial` when some
were switched, or `failed`. When another operation keeps the operation lock past
its limit, the addons left do not run, since each would wait as long. The notice
names what did not run or finish, also when the runner was killed, and leaves out
what has been switched since. An addon that fails before `activate` is undone
alone; one whose `activate` fails stays on, and the notice says so. The Setup
checks are cleared once and the page is drawn anew once, when all have run.

## Managed CloudPanel changes

Nginx and Twig patches use marked blocks regenerated from saved pristine
copies. Nginx writes validate with `nginx -t` and roll back if validation or
reload fails. `lib/panel-anchors.ts` centralizes patched template paths and
shared anchors. Maintenance Mode also owns a marked block in
`/etc/nginx/global_settings` validated before reload; runtime site toggles
touch flag files only and never reload Nginx.

A path unit repairs managed blocks when CloudPanel rewrites watched files, and
a 15-minute timer repairs service, socket, permission, and integration drift.
Legacy distro Nginx versus separate panel Nginx is detected from files and
services, never from version strings.

CloudPanel's header is a fixed-height non-wrapping flex row. `headerWrapStyle`
in `lib/panel-nav.ts` flattens its right wrapper so an injected update notice
can wrap cleanly, moving navigation to row two and the notice to row three below
960px. The manager sends those rules with the notice, and the header's script
adds them after the header's own styles. Panel Tweaks reuses `headerWrapStyle`
for its optional narrow-screen phone layout.

### After a CloudPanel upgrade

Each patched file has a baseline record under `/var/lib/clp-addons` via
`lib/baseline.ts` storing its unmarked text, SHA-256, path, and owning package
version: `cloudpanel` for panel files, or the package that owns
`global_settings`: `nginx-common` when dpkg's file list for it names the file and
no diversion does, otherwise what `dpkg-query -S` answers. If a file's unmarked
text still matches, repair patches it again and updates the recorded version.

A changed file is re-baselined and patched only when every condition holds:

1. dpkg reports the package settled, `ii` or `hi` with no error flag,
   preventing reads of half-written files during an active upgrade.
2. The package version is identical before and after reading the file;
   otherwise repair refuses as `busy`.
3. The installed version differs from the recorded version; same version or a
   pre-version record refuses as `edited` or `unrecorded`.
4. For conffiles, when `dpkg-query -W -f='${Conffiles}'` reports a checksum,
   the new file's MD5 matches it, because dpkg silently preserves local
   operator edits across upgrades that ship an unchanged conffile. If no
   package checksum is available, the maintenance reconciler passes `undefined`
   and `rebaselineVerdict` skips the MD5 check.
5. No marker text remains after stripping complete managed blocks.
6. The new text structurally fits: every anchor for a wanted template block
   appears once, with a missing required anchor or any repeated anchor holding
   the whole file and a missing optional anchor skipped; the master vhost has
   one port 8443 server block and no existing `/addons/` location;
   `global_settings` has no clashing variables, location, or 418 `error_page`.

An unrecorded file is never recorded mid-dpkg. Baselines are written only after
the patched file is in place and, for Nginx files, `nginx -t` and reload
succeed. Refusals leave the file untouched with a reason: `busy`, `edited`,
`unrecorded`, `stray-marker`, `anchor-missing`, `anchor-repeated`, or
`conflict`.

Re-baselining is safe for the master vhost and `global_settings` because
disabling strips blocks from the live file instead of restoring saved text. It
is never used for code-replacing mitigations such as System Tweaks' `clpctl`
wrapper or remote backup compression, which keep pinned hashes verified on
staging and checked by `tests/test-clpctl-guard.test.ts` and
`tests/test-backup-compression.test.ts`. See
[the clpctl wrapper](system-tweaks.md#clpctl-injection) and
[Retiring a mitigation](system-tweaks.md#retiring-a-mitigation).

CloudPanel updates and addons are never held back on unknown panel versions. A
refused template only withholds its injected link or button until a release
supports it; a refused master-vhost proxy leaves `/addons/` unavailable if the
upgrade dropped it, and a refused `global_settings` can leave the Maintenance
Mode check absent. `repair --rebaseline` drops only the version and conffile
checks, still requiring settled dpkg, no stray markers, and structural fit.

Held files are surfaced through the root `holds` verb, cached 30 seconds on the
Addons page, and through root-only `clp-addons status`, formatted by
`lib/panel-holds.ts`. See [When CloudPanel updates](../cloudpanel-updates.md).

### Package conffiles

`/etc/nginx/global_settings`, `/etc/nginx/nginx.conf`, and
`/etc/nginx/fastcgi_params` are `nginx-common` conffiles. Because
`unattended-upgrades` holds back packages with modified conffiles, a drop-in on
`apt-daily-upgrade.service` runs `clp-addons apt-hook pre` and `apt-hook post`
via `cli/conffiles.ts`, both allowed to fail without aborting upgrades.

`pre` acts only on edited files whose package has a newer `apt-cache policy`
candidate. It raises `/run/lock/clp-addons/conffiles-released` first, then
writes package text back without reloading Nginx; Maintenance Mode strips its
block only if the rest matches its baseline, then clears the baseline. `post`
removes the flag and runs repair to re-baseline and re-apply edits. Repair
skips while the flag is up and `apt-daily-upgrade.service` is active; a
leftover flag after an aborted run is ignored, or lapses after six hours if
systemd cannot answer. If Nginx reloads between `pre` and `post`, maintenance
pages and narrowed IP trust are briefly off. Interactive `apt upgrade` still
prompts normally. Verified by
`tests/integration/integration-conffile-upgrade.ts`.

## New sites

Addons declaring `newSites` run via `clp-addons-new-sites.path` watching
`/etc/nginx/sites-enabled` and invoking `clp-addons sync-sites`. Hooks run in
catalog order so Redirects clears replaced redirects before DNS plans records,
and DNS writes records before SMTP Relay binds mail logins. Each addon gets a
15-second head start rather than blocking subsequent hooks behind a slow fleet
check; one failure never skips the next. `sync-sites` takes no operation lock
since each addon takes its own, and work executing site code is queued as
background jobs, as in [WordPress Tools](wp-tools.md#new-sites). Update and
repair remove obsolete units listed in `LEGACY_UNITS` in `lib/paths.ts`.

CloudPanel writes a site's vhost before inserting its database row, and removes
the vhost before deleting the row. `sync-sites` reads site domains and IDs
read-only, compares against `/var/lib/clp-addons/new-sites-seen.json` where IDs
are never reused, and runs hooks only on a set change. When a site is in
flight, meaning a `<domain>.conf` vhost changed in the last hour has no row or
a row's vhost vanished while the vhost directory changed in the last hour,
`sync-sites` starts `clp-addons-new-site-rows.path` on
`/home/clp/htdocs/app/data` to catch SQLite rollback journal commits on
`db.sq3-journal`, and stops it once nothing is in flight.

The rows watcher stays off when idle because CloudPanel's monitoring agent
commits every few seconds. Because a path unit drops events occurring while its
service runs, `sync-sites` re-reads sites after starting the watcher and loops
if a row arrived. The service disables systemd's start limit because bursts
exceed five starts in ten seconds. Hooks do not re-run for an unchanged site
set after a failure; the 15-minute pass retries instead. If the database cannot
be read within its five-second busy wait, hooks still run and the rows watcher
stays on.

For post-row steps in the same panel request such as CloudPanel's WordPress
install, an addon can add `newSites.resumePending`. `sync-sites` runs it on
every wake for an hour after `new-sites-seen.json` last changed and keeps the
rows watcher active while any addon reports waiting or fails.

Addons waiting on HTTPS declare `certificates`. `clp-addons-certificates.path`
watches `/etc/nginx/ssl-certificates` where CloudPanel writes site and
custom-domain certs in place, running `clp-addons sync-certificates`
sequentially in catalog order. It re-runs three seconds after an initial pass
because key and cert are separate writes, and hooks no-op on renewals when no
site is waiting.

Addons following CloudPanel's Firewall page declare `firewall`.
`clp-addons-firewall.path` watches ufw's `user.rules` and `user6.rules` and
runs `clp-addons sync-firewall` in catalog order. See
[Firewall](firewall.md#protocols).

## One way to watch a job

`lib/job-stream.ts` serves `/api/jobs/:id` for polling or SSE when
`Accept: text/event-stream` is sent, and `/api/jobs/:id/events` for SSE.
Streams fetch an initial snapshot via the manager, then open one `watch-job`
stream through the gateway, where a privileged worker watches the job directory
in-process and pipes NDJSON using the addon's view mapper. A page that polls
instead uses `pollUntil` in `lib/assets/app-ui.client.js`, because each poll
starts a root worker: it slows to every 30 seconds while requests fail, waits
while the tab is hidden, and stops when the session ends. Each addon still
owns its `/jobs/:id` HTML view and unhandled routes.

`lib/job-store.ts` shares job execution: `queueJob` checks conflicts, writes
the record, releases the caller's lock, and launches a transient systemd unit;
`recordQueuedJob` handles manager jobs; `startJobTranscript` routes diagnostics
to the job log, keeps that log's newest 8 MiB at most, and drops write failures
rather than leaking to the journal;
state transitions write the terminal state last because watchers stop on it;
`emitJob`, `watchJob`, and `jobViews` answer gateway verbs; `jobIsLive` treats
a queued or running job as live while its unit is active or during its first
five minutes while `systemd-run` settles; `pruneJobs` fails stale ones.

Per-site batch jobs such as WordPress checks and Panel Tweaks size measurements
share `runSiteJob`, rendered with `jobProgressHtml` in `lib/app-ui.ts` and
tracked across reloads by `followJobProgress`. The progress sits in the section
whose control started the job, not in a banner above the page;
`paintJobProgress` updates every copy of a job a page shows. Job ID syntax
lives once in `lib/job-id.ts`, anchored at both ends because IDs join file
paths.

`readPanelSnapshot` in `lib/snapshot-reader.ts` returns the snapshot and its
age, converting unparseable timestamps to `Infinity` rather than `NaN` so
staleness comparisons never mistake corrupt data for fresh data.

## Shared interface

The shell in `lib/app-ui.ts` mirrors CloudPanel's header, navigation, theme
toggle, Admin Area link, and account menu. Its logo and icons are inline SVGs
so navigation never blinks while loading an image; the avatar is generic
because the manager never receives the panel user's gravatar. Up to 760px the
header matches Panel Tweaks' two-row phone layout. From 761 to 1199px, or to
1279px with the root terminal shown, the tools drop their labels so everything
fits on one row, and Panel Tweaks does the same to CloudPanel's own header; the
update notice takes a row of its own below 1440px, or 1600px with the root
terminal.

Every addon and manager page shares the shell's palette, cards, tables,
switches, setting rows, `badgeHtml` with five consistent state tones of
`ok`, `info`, `warn`, `bad`, and `plain`, one `<dialog>` shell with a
confirmation that supports a typed word, and one top-layer popover
notice holder. The notice holder stacks up to three deduplicated messages,
dodges the pointer's corner, pauses on hover, keeps errors until dismissed, and
mirrors text to permanent status and alert live regions for screen readers.
Tables use at most one solid button per card, muted styling for defaults, and
row-sized switches.

A `.badge` is coloured text, without a box. In a table of sites a normal state
(`ok`, `plain` and `muted`: In sync, Deployed, a version, Not checked) has no
colour, so in a list of dozens of sites the coloured ones are the rows to look
at.

Every popup starts with `dialogHeaderHtml`, its title and the word that closes
it, and most end with `.dialog-actions`; both stay in view while a long one
scrolls. A connect popup has its button beside the field instead.
A press on the backdrop closes it. `.dialog-wide` is for forms of several columns,
tables and long reviews. `autofocus` marks a form's first field, since the
browser would focus Cancel, and `showDialogError` puts an error below the
buttons. DNS's popup on CloudPanel's Settings page has the same shape in its own
styles, as the shell's do not reach it. The rules of look are in
[Popups](design.md#popups).

Key layout patterns:

- **Our own pages in the header.** On every administrator page under `/addons/`
  the header's Addons link is a button that opens a menu of Addons, Access,
  Setup and Updates, at every width, so the header is as tall as CloudPanel's
  and an addon's page leads to all four. On Access, Setup and Updates the button
  says that page's name, so the four pages keep their `h1` for screen readers
  only; an addon's page and Page not found show theirs. CloudPanel's own pages
  and site-scoped ones have the plain link; non-administrators, fragments and
  tool windows have neither. A click, a tap or a key opens the menu, and so does
  a mouse resting on the button, which keeps every page one click away. A mouse
  that was already there when the page opened does not, since that is where
  CloudPanel's own Addons link was clicked. `headerMenu` in `app-ui.client.js`
  runs this menu and the account's, and `busy` leaves both usable while a job
  has the page's other buttons switched off. At 400px and below the Root link in
  that row is its mark alone, which leaves the badge room from 345px up.
- **Rows on the Addons page.** An enabled addon's row opens it. One that is off
  is picked by pressing its row: an unseen checkbox as large as the row keeps the
  keyboard and screen readers working, and the highlight and a bright name show
  it. The heading says to select while nothing is picked, then counts, with Clear
  and Enable, and stays in view, or its buttons move to the bottom of the screen
  when its group is out of sight. **Disable mode** in the Enabled heading makes
  those rows pickable in the same way, except one that root has locked, which says
  how to unlock it. Nothing changes its place while a job runs: each row shows its
  own state, and the heading how far the job is, with the output folded away. One
  that failed stays picked, to try again, until the notice is dismissed.
- **A page that does not move sideways.** `app-ui.css` reserves the scrollbar's
  room on every page and draws all scrollbars thin and in the theme's colours;
  Panel Tweaks does the same on CloudPanel's pages. A tool window has no page
  scrollbar and keeps no room for one. `main` and `.form-page` have the widths
  of CloudPanel's content and of its new-site forms.
- **Notices with something to do.** `taskNotice` in `lib/notices.ts` puts the
  problem in a bold amber line, then what to do as plain text, then the root
  command as a block with Copy or the button that does it. `commandHtml` sets a
  command inside a sentence as a chip a click copies, and `commandsHtml` does so
  for those named in root's own plain-text messages. What an unchosen option
  still needs is plain text, since nothing is wrong.
- **Something to copy.** A command, path, key, address or log in a block of its
  own comes from `copyBlock` in `lib/notices.ts`, or `jobLogBlock` for a job's
  log: Copy is in the block's top right corner, stays there while the text
  scrolls, says what it copied, and is hidden while the block is empty. A value
  in a sentence or a list of details is a `copyChip`.
- **Multi-concern sections.** Pages use `sectionShellHtml` with `.section-shell`
  instead of stacking unrelated tools in one scroll. Their entries are tinted,
  never underlined like CloudPanel's site tabs. From 1240px, where
  `main` has its full width beside a scrollbar, they are a sticky 176px menu
  left of the content; below that, where the fleet tables need the room, a line
  above it. Up to 760px four or more are a menu that opens from the chosen one's
  name, with a dot while another needs a look. Tables beside the menu have 200px less, so their inner cells are
  padded tighter there and no column is lost. Active section persists in the URL
  hash, and deep links to inner IDs open their owning section first.
  `flashTarget` then rings the card a link points at, on every click, so a link
  to something already on screen still shows what it meant.
- **Focused first-run and host scope.** Pages missing a required connection
  render one setup card rather than empty config walls. Host-specific provider
  cards render nothing when the server is not on that host and has no saved
  credential.
- **Long lists.** On a computer a list over 12 rows with cards below it scrolls in
  a box with a sticky head; a phone cuts one over 10 rows behind a Show all button,
  via `FLEET_FOOTER_HTML`, but not where the list ends its page
  (`FLEET_NONE_HTML`). Search, Select all and bulk actions still cover `data-cut`
  rows.
- **Text actions.** `.text-btn` is the one look for an action that is not the main
  one beside it, with `.is-danger` for one that destroys something. It is drawn as
  text and touched at 44px.
- **Lists whose rows open.** `lineListHtml` and `lineHtml` with `line-list.css`
  draw the profiles of DNS, SMTP Relay and Resource Limits: `newSitesHtml` in the
  head says what new sites get, and deleting is in the window a row opens.
- **Tables of sites.** `.line-table` with `line-table.css` draws the sites of every
  addon, one line each, under `tableHeadHtml`. A row is opened by script, as Safari
  does not let a link in a table cover its whole row; `.line-open` in it is the
  link or button the keyboard reaches. Where nothing opens (Firewall, Resource
  Limits, WordPress Tools) the name is `.line-name` and what can be done is in the
  row. On a phone the cells stack under the name and `.line-extra` ones go. The
  zones of Firewall's Cloudflare edge, which hold a review each, keep
  `.fleet-table`, whose rows become labeled cards below 940px.
- **Notices.** `.notice` and `.alert` are a tint without a border, on a page as in a
  popup; `.is-quiet` makes one grey, for news that is not a warning.
- **One line per setting.** `settingLineHtml` with `setting-lines.css` draws every
  setting of System Tweaks, Panel Tweaks and Resource Limits, in a
  `settingListHtml` or `lineListHtml` card: `tip` is behind the "?", `note` is always
  in view, `details` makes the state a link to a popup, `action` stands beside the
  control, and `below` holds what is wrong. `labelTipHtml` puts a "?" beside a
  field's label. The row's id is `tweak-` and its key, which links from Setup and
  Firewall use. `working()` in `SETTING_LINES_JS` adds the line that says a change is
  running to that row.
- **Customizable selects.** Mouse users get styled native customizable selects
  while phones and unsupported browsers keep native pickers.
  `lib/assets/select-width.client.js` measures option text on a canvas to give
  content-sized selects a stable minimum width without forcing layout; Panel
  Tweaks joins it for the Sites application filter.
- **Server-rendered updates and live jobs.** Mutations return `html` from the
  page renderer; `repaintView` swaps `#clp-content` while preserving scroll,
  focus, disclosures with stable IDs, ticked rows, and `data-keep` inputs.
  Failed mutations leave the view intact. An update, or an addon's job followed
  from another page, auto-expands its live log in a card at the top. Manager jobs
  refresh from the server on completion, and reload after an update so new assets
  load.

Site-scoped pages render in site mode using `lib/site-context.ts`. An addon's
tab, its label and its site types come from `lib/delegated-addons.ts`, for the
shell's strip and the injected Twig alike. Standalone tool windows such as Terminal use
`renderToolWindow` without header, nav, or footer.

Site tabs for DNS, Git, Maintenance, and Staging mount directly inside
CloudPanel's site page via `lib/assets/site-embed.client.js`. Clicking a tab
fetches a fragment and mounts it in a shadow root to isolate styles from
Bootstrap. Scripts execute globally and look up elements through `CLP_ROOT`,
which points to `CLP_MOUNT` when embedded and `document` otherwise. One addon
mounts per page: re-clicking the active tab no-ops, while clicking a different
addon tab performs a normal page load so global bindings start fresh. Direct
addon URLs redirect to the panel site page with `clp-addon`, while `?embed=0`
forces standalone rendering. The loader starts fetching during HTML parse and
hides panel content until mount, fallback, or timeout to avoid flashing
CloudPanel's settings page. Non-admin tabs emit `hidden` with
`data-clp-delegated-tab` and are revealed from
`GET /addons/api/my-access?domain=<domain>`, which `clpMyAccess` in
`lib/my-access.ts` shares between the injected scripts of one page; Stager is
never emitted for `ROLE_USER`. A single injected stylesheet rule keeps CloudPanel's tab strip on
one scrollable row.

## Setup checklist

Nothing nudges an administrator unless something in use is broken, or they
asked for it: people install the addons to use one of them. So a step that is
open is no reason to show anything. Only these are: a guide the administrator
started, Action needed, unread release notices of enabled addons, and, until
root has an answer, the question about usage sharing, which the pop-up and the
Setup page ask.

`/addons/setup` asks what the administrator wants to do and offers five guides
from `manager/setup-guides.ts`, Secure this server first, because hardening
needs no domain or account elsewhere. They are a menu, not a checklist: each is
one line with its title that starts the guide, without its steps or how many are
done, since not picking one leaves nothing undone. Those with nothing left to do
come last and say Already set up or Skipped. The descriptions are for the
first-run pop-up only. The first started guide is open and the others are
minimized, which a click on the head of each changes until the page is loaded
again. A minimized one says how many steps are finished, skipped ones included; an
open one counts nothing, as each step ends in its own sign. Setup lists only what is set
up once, so using an addon day to day, such as making a staging copy, is no
step. Step names show only once their guide is started, one card per started
guide. A guide names its steps in order by id; a test refuses a step that no
guide names. A step that several
guides need, such as Connect DNS, is in each. Each guide stands alone: Secure
this server ends with Remote backups, the only step there that needs an account
elsewhere. Put your sites behind Cloudflare has the edge defaults before the
refusal, because they keep certificate renewals working, and Block forged
visitor IPs, because a forged address gets around the refusal. The step for
Cloudflare only on each site is done once the Hetzner or netcup step above it is,
which refuses direct visitors for all of them, and otherwise asks only for sites
whose every hostname goes through Cloudflare.

- **Starting** a guide adds it to that administrator's `guides` and enables
  nothing. Several can be started.
- **A step whose addon is off** has Enable in Addons, a link to the Addons page
  with that addon highlighted and picked. Enabling turns on the whole addon, not
  only that step, so it is asked in one place, with what it changes. The bar
  there leads back to the step, and Setup shows a job that is still running
  above the guides.
- **A guide ends** when no step in it is open, which includes locked steps
  behind a skipped one, or on Stop. The web server sees the first and
  asks root, with the `--finished` flag of `setup-pref`, to check it again and
  drop the guide from `guides`, unless the administrator changed something
  meanwhile. A step undone later therefore does not start it again; a real
  problem belongs in Action needed. It then goes last among the other guides, as
  Already set up, or as Skipped where every step was.
- **Starting one again** goes on where it was while a step is open. With none
  open it first clears the skips of its steps.
- **Every step is checked**, and none is marked as done by hand. Where a server
  is meant to stay as it is, such as a site on Don't handle, which is stored like
  one nobody has decided on, Skip says so.

After an action the page is drawn anew and the keyboard focus goes to what
stands in the control's place: after Skip the guide's next open step, after
undoing it that step, and after Stop or once a guide ended its line among
the other guides.

The header has no Setup link of its own, so it never gains or loses an item.
Setup in the [Addons menu](#shared-interface) has the badge of the header's
Addons link while there is a reason for it in Setup. It says why in its tooltip
and accessible name: what needs action, else the steps left, each once where
several started guides list it. Unread release notices leave it plain, since the addon's row shows them.
The page also names Setup when no addon is on.

Steps are declared on `AddonDefinition.setup` with `id`, `title`, optional
`why`, `requires`, `hostSpecific`, `whileOff`, `href`, and `check` returning
`done`, `todo`, or `na` with a reason and optional dynamic `href` and
`linkLabel`. Remote
backups lives in `manager/setup.ts`. A step named after the card it opens has
that card's title, and its button names the addon. A guide also lists every
prerequisite of its steps, so it can be finished by itself, and `orderSteps`
places dependent steps directly under their last prerequisite. Blocked steps
stay visible inline, name their prerequisite and jump to it on click instead of
opening empty panels, and a skipped step has only Undo. An open step says what its check found and has
one button; what else it offers, such as Skip, is text beside it, as Stop is
in the guide's head and Check again at the foot of the page. `why` is one short
line, shown while the step is open, only for a step someone would get wrong
without it: what stops working, or when to skip it. A skip counts in every guide
that lists the step. `hostSpecific` steps
returning `na` are omitted, unless the check says `listed`: the host is right,
but the server does not use what the step is for. The Cloudflare edge step needs
a saved Cloudflare connection, and the Hetzner and netcup ones that or a site
that is Cloudflare only. Until then they stay listed, greyed, with that reason,
and count as no step. Setup never asks whether the server uses Cloudflare, and a
step that opens later was already in sight.

An **Action needed** card above the guides surfaces urgent problems declared on
`AddonDefinition.actionNeeded`, such as missing Cloudflare permissions or Nginx
answering unknown hostnames. Only enabled addons and the manager raise them.
They cannot be skipped, turn the badge amber, and need no started guide. One is
only listed there: the suggestion to set up 2FA to an administrator without any
that counts, as nothing is broken and the refusal that needs it says so. It is
`quiet`, which leaves it out of the badges and the pop-up.
Failed or timed-out checks never raise Action needed items. Each names the
addon that raised it, or Addons for the manager's own, and links the page and
card that fixes it as Fix, or under its own `label` when the link is a guide or
another account's page; one only a root shell fixes has no link. A Cloudflare
token that lacks a permission links to the token itself, as Edit token;
`cloudflareToken` has Setup read the tokens again when the administrator comes
back. A step-up
notice about the viewer's own account is shown in their own words.

Every check re-runs from local state, so a done step can go back to `todo`
without undoing skips. `setup.json` in the manager's state directory keeps each
administrator's `guides`, `skipped` and `firstRun`; reading it drops
anything else. A step whose addon is off is open with a link to enable it,
unless marked `whileOff`; with `whileOff: "na"`, only not applying counts while off.
`/addons/setup` also provides inline flows for one-click hardening toggles,
panel hostname setup, and origin-aware passkey checks. When accessed through an
external HTTPS reverse proxy or tunnel without a CloudPanel custom domain,
`applyRequestOrigin` in `manager/setup.ts` detects the forwarded standard-port
HTTPS hostname, marks CloudPanel's domain done for the session, unblocks
Passkeys, and leaves Panel access Open with a reminder to protect direct port
8443. Refocusing the tab refreshes the page after a throttle.

Root verbs `manager setup` and `setup-pref` back the page and the guide. Checks
read local files, SQLite, and local services only, with a 10-second limit per
check and a one-minute pre-skip server cache; opening `/addons/setup` checks
fresh. The one exception looks up the sites' hostnames in DNS, for whether they
go through Cloudflare: `addons/firewall/site-dns.ts` waits at most 3 seconds,
keeps each answer 10 minutes, asks again after 20 seconds for a hostname that is
not proxied while Setup is open, and names what it could not look up yet. It
never asks for Cloudflare only on a site with a wildcard or regular expression
among its names. `clp-addons setup off` writes `/etc/clp-addons/setup-off`,
which ends the checks, the guides and the pop-up for everyone; `setup on`
removes it. Setup stays in the menu and then opens a page
saying how to turn Setup on, and unread release notices still light the badge.

The pop-up and the bar back to Setup are a shadow root mounted on addon pages
and, through the header snippets, on CloudPanel's own pages. Its loader, inline
in both headers, makes one request to `GET /addons/api/setup/guide` on each
page an administrator opens except Setup, for the badge, the pop-up when it is
due and the bar when a Setup link opened the page. An addon page adds
`addons=1`, without which a reply never asks about usage sharing. It mounts
what comes back only when the reply carries either, so neither stylesheet
reaches the other and normal loads carry only the loader: the pop-up's markup,
script and styles come with that reply. It also sets the CSRF cookie, which an
administrator who has opened only CloudPanel's pages lacks.

- **After a fresh install** the pop-up has two steps, while root has no answer
  about usage sharing. The first asks that, with Don't share and Share usage as
  equal buttons. The second, **What do you want to do?**, shows the five guides
  as tiles, two to a row where they fit. None is picked in advance: without a
  close button, that one would start for whoever only wants to get past the
  question. A tile is the label of a checkbox that lies unseen over all of it,
  so it can be clicked up to its edges, and the keyboard and screen readers use
  the browser's own control. At rest a tile has the thin border of the panel's
  buttons. The highlight alone shows a picked one: that border turns blue and
  the tile gets a blue tint. With forced colours, which drop the tint, the
  border is thick instead. A tile under the pointer has a darker border (lighter
  in the dark theme) and a grey tint, and one with the keyboard focus a ring
  outside its border. None of them changes its size or
  moves its text. Start, enabled once one is picked, starts those for this
  administrator and opens Setup; No guide, just let me look around starts none.
  Neither step has a close button or closes with Esc. A step too long for the
  screen scrolls between its header and its buttons, and fades out at the bottom
  while there is more.
  It opens only on addon pages, never on CloudPanel's own, where someone may
  need to fix a site quickly. Once usage sharing is answered, there, in Setup
  or with `clp-addons share-usage`, no administrator is asked again.
- **After an update** it shows **What's new in vX.Y.Z** from the unread
  [release notices](#release-notices), and opens for them only when an enabled
  addon has one: any Action needed first, then the enabled addons that changed,
  then enabled new ones, then new ones that are off. Every row, new or changed,
  leads to the addon on the Addons page and highlights it there, never to the
  addon itself, and opens the notes of one that is on. A changed addon shows its
  newest note in one line. An addon that is off and only changed is left out. Six
  addons fit, two rows of them kept for new ones that are off, and a line links to
  the Updates page, which keeps every note. A fresh install's notices start after its own release line, so it has
  no summary, and neither has an update without notices, whose Action needed
  shows in the badge. Got it, the close button and Esc deal with the release
  for this administrator but leave the notices unread on the Addons page. Open
  Setup is there only while a started guide has an open step or something needs
  action. While usage sharing is unanswered, its question is the first of two
  steps, the summary is the second in place of the guides, with a line that
  links to them in Setup, and both open only on addon pages. A later summary
  opens on CloudPanel's pages too.
- **A link out of Setup** carries `clp-setup=<step>`, or `enable:<step>` when it
  leads to the addon the step needs. The loader strips it and
  keeps the step in `sessionStorage` for that tab and path, so the bar back to
  Setup survives CloudPanel's reload after a save and new tabs work too. It also
  stays on CloudPanel's pages below that path, such as a backup provider's form. On
  arrival it scrolls to and pulses the `#id` target, or on CloudPanel's pages the
  card holding the Custom Domain or Remote Backup field, or Account → Security's
  card; a missing target leaves only the bar. Back to Setup or close clears it.
  While Setup is off the guide shows no bar. The loader holds the bar's height
  as page padding from the first paint and the bar fades in, so nothing jumps.
  CloudPanel pins its own footer to the bottom of its pages, over the bar, so
  the loader hides that footer until the bar is closed.

Both steps are saved together, in one `POST /addons/api/setup` with the second
step's answer, so a reload or a closed tab in between has answered neither and
both are asked again. Root checks the guide names and the administrator, saves
the guides and what the summary listed, and usage sharing last: that is what
ends the two steps, and an answer another administrator gave first stays, which
the pop-up then says. If only that last save fails, the picked guides stay
started, and a later answer adds to them; Stop in Setup ends one.

The answer names the release and administrator the pop-up was shown for; one
from before an update or another account's sign-in is refused with a reload
hint. The pop-up closes, and a link in it goes on, only once root has kept the
answer. When it was not kept, or no reply comes within 20 seconds, it says so
and offers Close for now, which saves nothing, so the next page it opens on
asks again. That button is off while another try is on its way. Modified clicks open a new tab as usual. Focus moves to each step's
heading, which "Step 1 of 2" describes, and Tab stays inside.

Opening Setup answers nothing, so whatever is due stays due. A release with
nothing due is closed at once, so enabling an addon later in it pops up
nothing; root checks that again before keeping it, so a reset made meanwhile
stays. It never shows while Setup is off. The record is `firstRun` in
`setup.json`, updated under its lock, and keeps the notices' keys so a later
release shows only newer ones. "Show the update pop-up again" at the bottom of
Setup, there only while an enabled addon has notices left unread on the Addons
page, clears the record and opens it. A fresh install has none, and Setup lists
the guides and asks about usage sharing itself. If usage sharing was answered
in the pop-up, Setup refreshes before a link in it jumps to its step.

**The Addons badge.** The loader also draws a badge on the Addons link in the
header, with the same script and stylesheet on CloudPanel's pages, inside the
same `ROLE_ADMIN` block, and on administrators' addon pages: amber while Action
needed has items, else a dot while a guide this administrator started has an
open step or an enabled addon has an unread release notice. Nothing else lights
it, and opening the Addons page does not clear it. The link's accessible name
says which, as does its tooltip where it opens no menu, and so do those of Setup
in the menu. It is absolutely placed in the link's own side padding, so the row
does not change width or wrap for it. The Admin Area's header has no Addons
link, so it shows none.

Each guide reply carries the badge state, as do Setup's own replies, and the
tab keeps the last one in `sessionStorage`, drawn as the header is parsed. The
Addons page also carries the state the web server remembers, so a new tab draws
its badge and the menu right at once, and takes the notices out of it when
the last unread ones of an enabled addon are read there or their addon is
switched off. The state names its administrator, and the link carries in
`data-user` the account the page was drawn for: CloudPanel's own
`app.user.userName`, or the signed-in one on the manager's and the addons'
pages. So a second administrator signing in on the same tab never sees the
first one's badge or reason; a refused reply clears both.

The web server remembers each administrator's badge and any pop-up that is due
up to the age of root's checks cache (at most one minute), so most page loads
need no root call; `?fresh=1`, `?bar=` and replies with the page always ask
root. Pages asking while root still answers the same administrator share that
answer, except `?fresh=1` and changes. It keeps one entry per administrator and
proxy hostname, since `applyRequestOrigin` can finish CloudPanel's domain
through a tunnel but not on port 8443. Every Setup answer with no pop-up due
renews an existing entry up to root's cache expiry, opening Setup replaces it,
and expired entries are evicted on read. A Setup change, even one whose answer
fails, drops all of that administrator's entries before its own answer may be
kept. One that answers usage sharing drops everyone's, as do marking notices
read, a usage-sharing answer in Setup, switching an addon on or off and reading
that job's end. Each of these, and opening Setup, advances an epoch, so a root
answer begun before it is never kept or shared; of two changes at once, the
later answer is not kept either.

While an enable or disable job is queued or running with a live runner, root
marks its Setup answers `jobActive` and neither root nor the web server keeps
them. The job clears root's `setup-checks.json` before it reads as ended, so the
next request keeps the new state even when no page watched the job. Clearing
also advances `setup-checks.json.gen`: checks begun under an older generation
are not written, and a cached answer from one is not read. Root reads the
administrator's guides and skips after the checks, so a change saved meanwhile
counts.

While root has not answered the usage-sharing prompt, where `answered ===
false`, `/addons/setup` shows a card with the exact payload for this server
behind a disclosure, and equal Share usage and Don't share buttons posting to
`POST /addons/api/usage-sharing` with `first: true`, which root saves only
while still unanswered: a prompt another administrator already answered says
so instead of reversing them. Once
answered, it collapses to a footer switch with a payload disclosure; see
[Opt-in addon usage sharing](releases.md#opt-in-addon-usage-sharing).

## Browser assets are files

Browser CSS and JS live in `.css` and `.client.js` files beside their modules
and are imported `with { type: "text" }`. Scripts are never bundled, and only
their local names are shortened: HTML inline handlers call top-level functions
by name. `tools/browser-assets.ts`, run by `tools/build.ts`, minifies scripts
and bundles and minifies CSS so `@import` works across shared stylesheets; it
inserts a space after `{` before `{`, `%`, or `#` so Twig never parses minified
assets as tags, and strips all comments. The binary holds every text import
(`.client.js`, `.css`, `.php`, `.sh`, `.html`) in one `zstd -22` file, unpacked
when the first of them is imported and dropped once they are read; source runs
and tests import the files themselves. Three large vendored scripts
(`addons/terminal/app/vendor/xterm.js`,
`addons/terminal/app/vendor/addon-webgl.js`, and
`addons/maintenance/app/ace-mode-html.js`) are imported `with { type: "file" }`.
`tools/browser-assets.ts` gzip-compresses them with libdeflate's level 12 into
`$bunfs`. `staticAssetResponse` in `lib/app-http.ts` caches only their raw
embedded bytes, serves them with `Content-Encoding: gzip` when `Accept-Encoding`
allows gzip, decompresses them on demand otherwise, and sets `Vary:
Accept-Encoding`. `tools/dev-assets.ts`, preloaded via `bunfig.toml`, bundles
CSS unminified for preview and tests and emits `?watch` imports for `bun
--watch`. Dynamic values use bare identifiers or string tokens substituted at
import time; only function-body fragments and Twig-indented `<script>` blocks
remain in TypeScript.

The manager sends its pages and JSON plain, and CloudPanel's Nginx gzips them. A
page that shows a lasting secret beside text an outsider can choose must not be
compressed, since the length would then leak the secret (BREACH). It is sent
with `UNCOMPRESSED` from `lib/app-http.ts`: `Content-Encoding: identity` stops
Nginx, which ignores `no-transform`, and `no-transform` stops Cloudflare.
[Git's site page](git.md) does this.

Shared client assets provide `repaintView`, `notify`, `confirmAction`,
pre-paint theme initialization, the job watcher, and fleet helpers.
`paintFleetSelection` updates selection counts and `data-needs-selection`
controls. `fleetFilterHtml` adds search and grouped multi-select filters on
tables with six or more sites, matching OR within a group and AND across groups
on `data-show`; rows hidden by search or filters are deselected, except WP
Tools' Connect all unconnected. Desktop `th[data-sort]` headings sort by text
or `data-sort-<key>`, placing empty values last and breaking ties by domain;
active filters and sort survive repaints and apply before the phone 10-row cut.

The search, the filters and the sort are in the address too, as `find`, `show`
(once per filter) and `sort` (`-` in front for descending), so a reload, Back and a
shared link open the same list.
`history.replaceState` writes them, so typing adds no history entry; without a
search, filter or sort nothing is added, a value the page does not know is dropped,
and other parameters and the hash stay as they are. Until the script has filtered
such a list, `is-finding` on `<html>` keeps its rows undrawn. A page mounted in
CloudPanel's own neither reads nor writes the address, which is the panel's. A new
query parameter or preview switch must not take one of the three names. A row that
opens a page hands it the list's address through `sessionStorage`. The page takes it
once and keeps it in `history.state`, and its link back, marked `data-list-back`
with the site, goes there. Reached another way, or in another tab, the link opens
the whole list. The addon pages send no referrer, so that cannot tell.

`SITE_TABLE_JS` is the script of a `.line-table`: opening, picking, sorting and
searching. Select in the head, offered from two sites, makes a click on a row pick
it instead of opening it, and shows the count, Select all, Cancel and the page's
own actions, at the bottom of the screen on a phone. The checkbox is visually
hidden and there for the keyboard only then; Escape stops. With a search the head's
title and count are for screen readers alone.

## Reading the panel database

Root code reads CloudPanel's SQLite database through `lib/panel-db.ts`:
`withPanelDb` opens it read-only with a busy timeout and closes it, while
`openPanelDatabase` holds it open for multi-step reads or writes. Each caller
defines what an unreadable database means.

## Public DNS lookups

The binary has no c-ares, so `resolveAddresses` in `addons/firewall/resolve.ts`
asks the server's nameservers itself: over UDP, then over TCP when the answer is
truncated (`TC=1`) or none comes. It returns nothing only for a name DNS says
has no addresses and throws when a lookup fails, so a caller cannot take a dead
resolver for a hostname that answers no one. [Firewall](firewall.md) is its only
caller.

## What a server asks outside by itself

Besides the providers an operator connects, two requests, neither by opening a page:

- the [daily update check](releases.md#daily-update-check);
- [DNS's look for its public IPv4](dns.md#server-addresses), only behind a router and
  with a provider connected: at each check, as a typed address is taken out, and every
  30 seconds with Automatic on. Nothing on such a server knows the address, and it can
  change at any time. Cloudflare's `1.1.1.1` answers, and gets nothing but the request.

## Live panel data

The manager fetches live site and port details from the root gateway, which
reads a consistent SQLite snapshot and adds ports from addons and active
listeners. Domain, site user, site type, Varnish capability, and allocated
ports cross the socket; no snapshot is written to disk.

Site-scoped pages also show CloudPanel's instance address by reading the
one-hour cached value via `lib/panel-public-ip.ts` and omitting the field when
absent or expired.
