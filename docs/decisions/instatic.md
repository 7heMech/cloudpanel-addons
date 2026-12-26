# Instatic CMS

## Panel access

Administrators always have full Instatic access. It is listed in
`lib/delegated-addons.ts` so administrators can configure per-role and per-user
access under `/addons/access` (defaulting to `Site Write` for
`ROLE_SITE_MANAGER` and `Off` for `ROLE_USER`).

- **`Read`** shows only instances and jobs belonging to sites CloudPanel grants
  the caller (`panelUserSites`), plus read-only container status, logs, and
  site/admin links.
- **`Site Write`** adds start, stop, restart, update, recreate, and snapshot
  on those owned instances.
- **Creating and deleting Instatic sites** (`GET /new`, `POST /api/instances`,
  `POST /api/instances/<domain>/delete`, and root `create` and `delete`)
  requires `ROLE_ADMIN` or `ROLE_SITE_MANAGER` with `Site Write`, and is always
  refused for `ROLE_USER` even when granted `Site Write`: delete also removes
  the CloudPanel site the addon created. The dashboard omits Delete for
  `ROLE_USER`. The New
  Site tile renders hidden in Twig for `ROLE_SITE_MANAGER` and is revealed only
  when `/addons/api/my-access` confirms `Site Write` on Instatic (and is never
  emitted for `ROLE_USER`).

The addon header omits Addons and Admin Area links for non-administrators. Job
streams recheck both the active CloudPanel session/role and
`manager/access.json` every 15 seconds in both the manager and the root
gateway; expiry, deactivation, demotion, or policy revocation closes the
stream. Installation and addon settings remain on the administrator's manager
pages. Image selection is limited to exact versions of the fixed Instatic
registry image; callers cannot supply container commands or mount paths.

Lifecycle actions return dashboard HTML from the same renderer as
the first load, and the page repaints in place and reports the outcome. A
snapshot and a deletion are jobs, as copying and compressing a site's uploads
can outlast a web request; their row shows the step, and a failure until the
site's next job. While a site's job runs, any other change to that site is
refused at once, and its row leaves those buttons out. The snapshot
and delete commands without `--async` still wait; an update is refused, or one
queued earlier would undo it. A job runs once, and a
snapshot, deletion or update only on the instance it was queued for, by its
creation time, as another can be made at the same domain first. An
update is a job, like a creation: one update opens its job page, which streams
the log, including a rolled-back update's container output. Sites can be
selected and updated to the latest version or restarted together; each update
is its own job. While any job runs, the dashboard fetches itself again every
four seconds, and an updating row shows its step and cannot be selected. A job's
Log link stands beside the State badge, and its step or failure below, with
image, container and site names left to the log. A
failed update is named on its row until another replaces it. From six sites
the shared search has filters for update available, not running, can't send mail
and version, and every heading sorts. The number of updates is beside the table's
title. A site not yet on the mail network says so on its row: a recreate gives it
mail on its current version, and so does an update when there is one. On a phone
the number of updates has a line of its own, so ticking a site leaves the sticky
header's height as it was. A finished job
repaints its result view. A site's name is plain text, so clicking it selects
the row like the rest of it; Manage starts with Open admin and Visit site and
opens a menu. A phone has no menu: Update, Stop or Start, Snapshot, Logs and
Delete sit in the row, with Recreate for a site not yet on the mail network,
and the rest stay on a wide screen.

The dashboard reads instances, jobs and registry tags in parallel. A
creation that is queued, running, or failed with no instance to show for it is a
row at the top, linking to its job page. An instance is deleted from the panel
when the action's `list` says `panelSite: false`; such a row offers only Logs and
Delete. Update appears only when the registry has a newer version and offers only
newer versions. When ghcr.io cannot be reached, Update is disabled and no tag is
called the latest; the failure is remembered for a minute, so repaints do not each
wait out the 8 s timeout. Delete asks for the domain to be typed, and removes the
CloudPanel site only when the addon created it. The New site form reads only the
tag list: the port is chosen when the site is created. Its Back link returns to
CloudPanel's site chooser (`/site/new`) when entered through the New Site tile,
which adds `?from=new-site` to the form URL. Otherwise it returns to the Instatic
dashboard. The query selects between these two fixed destinations and survives
a reload.

A creation job records `certificate` (`issued`, `failed` or `none`), and a failed
request is a warning on the job page; records from 1.5.x, without it, keep the
old wording. The creation log lives with the job record and expires with it.

## Instance model

Each site is a CloudPanel reverse proxy backed by a Docker container bound to
`127.0.0.1`. The action accepts exact image versions and records the domain,
port, version, site user, and ownership of the CloudPanel site under
`/var/lib/clp-addons/instatic/`.

An existing CloudPanel site is adopted only when it is already a reverse proxy
to the requested local port. The panel hostname itself is always rejected.

`clpctl` takes a new site user's password as an argument, which any local
account can read in `/proc` while it runs. The addon replaces that password
through `chpasswd` on stdin (`replaceSiteUserPassword` in `lib/site-user.ts`)
as soon as the site exists. When it cannot, the creation fails like any other:
CloudPanel is asked to delete the site, and the error says when it could not.

A site the addon creates gets the site user CloudPanel's own New Site page
would have suggested: the registrable label, then any subdomain labels in the
order they are written, so `the.staging.example.com` becomes
`example-the-staging`. The panel reads the registrable label off the public
suffix list and ignores a bare `www`, so `www.example.co.uk` is `example`.
Hyphens within domain labels are preserved, so `example-blog.com` is
`example-blog`. Recognizable names make sites easy to identify beside sites
the panel named itself. CloudPanel allows one site per site
user, so where two domains want the same name -- they differ only in their TLD
-- the next free `-2`, `-3` is taken instead.

The addon resolves suffixes with the pinned `tldts` package, including private
suffixes, wildcard rules and exceptions. Its list is bundled into the binary;
site creation needs no network lookup. Updating `tldts` updates that snapshot.
An unlisted suffix uses the final domain label, and all preceding subdomain
labels are retained. Names are limited to 32 characters and prefixed with `s`
when they do not start with a letter.

## Docker dependency

Instatic declares `requiresUnits: ["docker"]` (`addons/instatic/addon.ts`).
`clp-addons enable instatic` -- whether run from the CLI, the menu or the
Addons UI -- provisions Docker itself when it is missing: download
`get.docker.com` and run it, then `systemctl enable --now docker`
(`ensureRequiredUnits` in `cli/provision.ts`). Enabling instatic
never fails just because Docker was never installed; it only fails if that
provisioning itself does not bring the unit up. When no `docker.service` unit
file exists (`serviceInstalled` in `lib/systemd.ts`), the Addons page says so
and asks before enabling; the CLI and menu say it and go on.

Upstream publishes `ghcr.io/corebunch/instatic` for `linux/arm64` from 1.0.0;
earlier tags are `linux/amd64` only. On arm64 the version list leaves those
out, and the action refuses them for `create` and `update`
(`tagArchRefusal` in `addons/instatic/app/tags.ts`).

## Email

Instatic's SMTP connector takes a host, port and optional login. SMTP Relay
knows a site by the Unix login postdrop records, which a container's SMTP
connection does not carry, so the addon bridges the two
(`addons/instatic/mail-bridge.ts`, `addons/instatic/mail.ts`):

- Containers run on the `clp-instatic` Docker network, whose bridge interface
  has the same name and which keeps containers from reaching each other, with `--add-host smtp-relay:<gateway>` and
  `MAIL_ALLOW_PRIVATE_HOSTS=1`, which lets Instatic use a private address,
  without a login or STARTTLS. Instatic still refuses an IP literal without
  it. A container made before the network existed joins it when it is made
  again. An update or a recreate does that, and so does the next start of one
  that binds its paths in the site home. One still on the old layout in the
  state directory needs the update or recreate. The dashboard names them.
- `clp-addons-instatic-mail.socket` listens on the gateway's port 2525 (Postfix
  holds 25 on every address) with `Accept=yes`, and each connection runs
  `clp-addons instatic-mail` as root, for at most ten minutes. The listener knows the container by its
  source address on that network, and accepts it only when it is an
  `instatic-<domain>` container with an instance record, labelled
  `clp-addon=instatic`, and running as that domain's site user now. Any
  other address is refused at the greeting. A host process cannot borrow a
  container's address: the replies go to the container.
- Each message goes to `/usr/sbin/sendmail -i -f <sender> -- <recipients>`
  through `runuser` as the site user (`deliverAsSite` in
  `addons/smtp/submit.ts`), so Postfix holds it to the site's senders and
  routes it like the site's PHP mail. When SMTP Relay has a From rule for the
  site, the From is rewritten as `smtp-submit` would. A site whose rule has no
  From, one SMTP Relay does not relay, loses an envelope sender outside its
  domains. With no rule, as with SMTP Relay off, the sender is passed as given
  and the mail is ordinary local Postfix mail. Sendmail's temporary failure (75) answers
  451; any other failure 554, and so does a login Postfix refuses, as a held
  staging copy's, though sendmail exits 75 for it (see [Stager](stager.md#mail)).
- ufw drops container traffic to the host, and CloudPanel's Firewall page
  rebuilds ufw, so the `firewall` hook adds
  `allow in on clp-instatic to <gateway> port 2525 proto tcp` again after each
  rebuild. Repair and enabling restore the units and the rule once the network
  exists; disabling removes them and leaves the network to its containers.

After a create, update or recreate passes its health check, `docker exec`
runs a script in the container, as the site user, against Instatic's SQLite
database. If Instatic has mail tables and neither a connector nor mail
defaults, the script adds a login-free SMTP connector for `smtp-relay:2525`,
the row Instatic's own form writes, and makes it the default sender as
`noreply@<domain>`. The instance record then keeps `mailConnected`, set too
when the mail setup was already there, so a connector the admin removes is not
added again. An Instatic without mail tables is tried again at the next
update. A restore from backup brings its own mail setup.

`MAIL_ALLOW_PRIVATE_HOSTS` also lets an Instatic admin point a connector at
other private addresses: the server's own services that ufw lets the network
reach, and the rest of the server's private networks. A connector only speaks
SMTP, so that is a port probe, not a way in.

## Storage and replacement

The live SQLite database and environment file are outside the document root at
`/home/<site-user>/instatic/<domain>/`; uploads stay under the site's `htdocs`
directory. This lets CloudPanel back up the complete application while keeping
private files out of the web root.

The site's user owns every directory above that storage and can swap any of
them for a link, so root never acts on it by path. `lib/no-follow.ts` opens
each directory one component at a time without following links, and root then
copies, removes, `chmod`s and `chown`s through the open descriptor
(`/proc/<pid>/fd/<n>`). SQLite opens the database, its WAL and its shared
memory by name, so a backup checks that every file SQLite opened is one of
those three in the held data directory before copying anything. Snapshots are
assembled in the instance's root-owned state directory, where an update's stays,
and only a finished archive is moved into the site's `backups` directory.

Docker takes paths, so each one a container is given is checked around it:

- `docker create` reads the environment from a `0600` copy in a `0700`
  directory of the instance's state directory, written from the content root
  has just checked and removed once the command returns. A link at
  `.instatic.env` would otherwise put another site's key into this container.
- The mail bridge, which runs many commands, is set up before the storage is
  checked.
- Docker looks a bind's path up again, as root, at every start, so it is never
  given one in the site home. The container binds
  `/run/clp-instatic/<domain>/data` and `uploads`, two empty directories only
  root can reach. For each start the addon opens the site's directories without
  following links, sets their owner, mounts them there by descriptor, compares
  device and inode, runs `docker start` and unmounts them. A container keeps
  what it was started with; one started by hand gets the empty directories.
- After the start, the directories the container has at `/app/data` and
  `/app/uploads`, read through `/proc/<pid>/root`, are compared with the ones
  root checked, and a container with any other is killed. That check alone would
  come too late: the container runs as the site user's own uid, which can open
  its directories through `/proc` before it is killed.

A container that fails a check is removed when it is new, and left stopped when
it is an existing one. A container of an earlier release binds the paths in the
site home, so its next start makes it again, at the version and port in the
instance record.

## Restarts

Containers have no Docker restart policy. The site user has the container's uid
and can kill it at any moment, and Docker would start it again with nothing
checked. Each site that is meant to run has an enabled
`clp-instatic@<domain>.service` instead (`addons/instatic/supervisor.ts`), which
runs `clp-addons instatic-supervise <domain>` as root:

- It takes the site's lock, starts the container with every check above, lets go
  of the lock, and waits in `docker wait`. A container already running is left
  alone when its directories are the site's own, and started again otherwise.
- However the container ends, the command fails, and systemd runs it again three
  seconds later, without giving up. The same start follows a reboot, a Docker
  restart, and `docker stop` by hand.
- It does nothing for a site whose unit is no longer enabled, that has no
  container or instance record, or that CloudPanel no longer has.

An enabled unit is what tells a crashing site from one stopped on purpose, so
Docker's `exited` is reported as `restarting` while the unit is enabled. Stop
and delete disable the unit before they touch the container. Start, restart,
update, recreate and restore stop it first, so it cannot start a container being
replaced, and enable it once the site serves or its previous container is back.
When the unit cannot be stopped, the operation leaves the container alone. After
a rollback that did not finish the unit is disabled, so nothing starts the site
on data in an unknown state.

Repair and enabling the addon take Docker's restart policy from containers of an
earlier release and enable the units of those that run, without stopping them.
They also start an enabled unit that an interrupted operation left stopped. A
site whose lock is held is left to the operation holding it.
The command does not need the addon enabled, so its sites survive a reboot while
it is off. `self-uninstall` refuses while an operation holds a site's lock, since
that operation would enable the unit again at its end. It then removes the units,
leaves the containers running and names the sites that nothing starts again. If
the units cannot be removed, `clp-addons` stays installed.

## Replacement and rollback

An update, and a recreate that moves older storage, take a clean local snapshot
before replacing the container. The uploads are copied while the site still
serves; once it is stopped, only those whose change time or inode moved on since
are copied again, and any written less than a second before its first copy, as a
later write might not show; then the database and the key. Storage from an older
release is also copied into the site's home while the site is stopped, so moving
it takes as long as its uploads do. The snapshot stays the directory
this made, as compressing media takes minutes, saves nothing, and would have the
site wait. Updates run one at a time, each unit waiting in `flock` for its turn,
so a bulk update does not take every site down together. An update run without
`--async` takes no turn.

An update, that recreate and a snapshot taken by hand first measure the data and
uploads, and stop when copying them would leave less than 5% of the disk, or less
than 512 MiB, free. A deletion's archive and the scheduled backup, which holds no
uploads, are made regardless: deleting a site is how space is won back. The
archive itself still has to fit, or nothing is deleted.

The recorded data and encryption key are retained, and a failed health check
restores the previous version. A rollback gives the previous container its name
back first, and what cannot be removed or restored, such as a directory the site
user has replaced by a link, is reported without stopping the steps after it. The
container is started only once its name and its data are back. An instance that
was stopped before an update is started for the check and stopped again after it;
one that was crash-looping stays running. The check needs a 2xx or 3xx from the container
itself, then a 2xx, 3xx, 401, 403 or 503 through Nginx: a site that
allows Cloudflare only refuses the server's own address with 403, and maintenance
mode answers 503, before the request is proxied. Both kinds of snapshot share a
rolling window of five. Deletion writes a separate final archive and does not prune earlier
deletion archives.

Repair removes the `.snapshot-*`, `.rollback-*` and `.run-env-*` working copies
a killed operation left, when the site's lock is free and no process has a file
open in them. It never removes `.restore-*`, which after a failed restore holds
the only copy of the previous data.

## CloudPanel Remote Backups

A scheduled recovery archive combines a consistent SQLite copy, the encryption
key, and instance metadata. It is written atomically into the site user's home
so CloudPanel Remote Backups can capture it with uploads. Recovery is explicit
through `recreate --from-backup`; ordinary recreate always uses live data.

The site user can replace that archive at any moment, so a restore opens it
once, following no link and accepting only a regular file, copies it into a
`0700` staging directory of the instance's state directory, and reads the
metadata, key and database from the copy. All three then come from one archive,
and never from one root was led to in between. An archive over 512 MiB,
metadata or a key file over 64 KiB, a database over 1 GiB, or a member that
takes more than 60 seconds to read is refused, so a crafted archive cannot fill
the disk or hold a root process. A backup over one of those sizes fails before it
replaces the previous archive, so it never takes away one a restore accepts.

Database and uploads are captured at different times, so the Remote Backup is
not a single point-in-time application snapshot. See the operator steps in
[Back up and restore Instatic](../instatic-backups.md).
