# Instatic CMS

## Panel access

Administrators always have full Instatic access. It is listed in
`lib/delegated-addons.ts` so administrators can configure per-role and per-user
access under `/addons/access` (defaulting to `Site Write` for
`ROLE_SITE_MANAGER` and `Off` for `ROLE_USER`).

- **`Read`** shows only instances and jobs belonging to sites CloudPanel grants
  the caller (`panelUserSites`), plus read-only site status, logs, and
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
pages. A caller chooses an exact version of Instatic and nothing else: where it is
downloaded from, how it is run and which directories it gets are fixed.

Lifecycle actions return dashboard HTML from the same renderer as the first
load, and the page repaints in place and reports the outcome. A snapshot and a
deletion are jobs, as copying and compressing a site's uploads can outlast a web
request; their row shows the step, and a failure until the site's next job.
While a site's job runs, any other change to that site is refused at once, and
its row leaves those buttons out. The snapshot and delete commands without
`--async` still wait; an update is refused, or one queued earlier would undo it.
A job runs once, and a snapshot, deletion or update only on the instance it was
queued for, by its creation time, as another can be made at the same domain
first. An update is a job, like a creation: one update opens its job page, which
streams the log, including what the server of a rolled-back update said. Sites can be
selected and updated to the latest version or restarted together; each update is
its own job. While any job runs, the dashboard fetches itself again every four
seconds, and an updating row shows its step and cannot be selected. A job's step
or failure stands beside the state, with container and site names left to
its log. A failed update is named on its row until another replaces it. From six
sites the shared search has filters for update available, not running, can't
send mail and version, and every heading sorts. The number of updates is in the
table's head. A container not yet on the mail network says so on its row: a
recreate gives the site mail, and so does an update when there is one. A
finished job repaints its result view. A row opens the site's window on a
computer and a phone alike: its state and version, the log of a job that runs or
failed, and everything that can be done with it, from Open admin to Delete. Only
Update is also in the row, while there is one.

The dashboard reads instances, jobs and Instatic's releases in parallel. A creation
that is queued, running, or failed with no instance to show for it is a row at
the top, linking to its job page. An instance is deleted from the panel when the
action's `list` says `panelSite: false`; such a row offers only Logs and Delete.
Update appears only when there is a newer release this server can run, and offers
only newer versions. When GitHub cannot be reached, no Update is offered and no tag is
called the latest; the failure is remembered for a minute, so repaints do not
each wait out the 8 s timeout. Delete asks for the domain to be typed, and
removes the CloudPanel site only when the addon created it. The New site form
reads only the tag list: the port is chosen when the site is created. Its Back
link returns to CloudPanel's site chooser (`/site/new`) when entered through the
New Site tile, which adds `?from=new-site` to the form URL. Otherwise it returns
to the Instatic dashboard. The query selects between these two fixed
destinations and survives a reload.

A creation job records `certificate` (`issued`, `failed` or `none`), and a failed
request is a warning on the job page; records from 1.5.x, without it, keep the
old wording. The creation log lives with the job record and expires with it.

## Instance model

Each site is a CloudPanel reverse proxy to Instatic's own server, which runs as
the site's user in a systemd unit and listens on `127.0.0.1`. The action accepts
exact versions and records the domain, port, version, runtime, site user, and
ownership of the CloudPanel site under `/var/lib/clp-addons/instatic/`.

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

## Running a site

Instatic publishes its server as one executable with its assets, so a site needs
no container runtime. `addons/instatic/systemd.ts` writes
`/etc/systemd/system/clp-instatic@<domain>.service` for each site, and nothing of
clp-addons runs while the site does. Instatic's own command-line installer is not
used: it brings its own web server and accounts, where a CloudPanel site has both.

- The server runs as the site's user with no capabilities and `NoNewPrivileges`.
  The file system is read-only (`ProtectSystem=strict`) except for the site's data
  and uploads directories, a private `/tmp` and its cache. `ProtectHome=tmpfs`
  leaves only the site user's own home in `/home`, read-only and without its
  `.ssh`, so a flaw in Instatic reaches no other site's files and changes nothing
  of this one's but its data and uploads.
- The server shares the host's network, as a PHP site does: it can reach what
  listens on the server's loopback addresses.
- systemd sets the mounts up in a namespace of the unit, from paths the site user
  can replace by links. That gains the site user nothing: the server is that user
  and gets no right to what a link leads to.
- The environment, with the site's encryption key, is a root-owned `0600` file in
  the instance's state directory, written from the content root has checked. A key
  with characters systemd would read as syntax is refused.
- `~/instatic` and `~/instatic/<domain>` belong to root with the site user's group
  and mode `0750`, so that the server can pass through them. The site user can still
  replace `~/instatic` as a whole, which [Storage](#storage-and-replacement) deals
  with.
- Instatic unpacks programs at its start and runs them, which a `/tmp` mounted
  `noexec` prevents, so its `TMPDIR` is `/var/cache/clp-instatic/<domain>`.
- Before a start the port has to be free, and the health check also needs the site's
  unit to run and its account to be the one that listens on the port, so nothing
  another account puts there passes for the site.

## Versions on this server

Each version is kept once, in `/opt/clp-addons/instatic/<version>`, for every site
that runs it (`addons/instatic/release.ts`). Only root can change it. The archive
comes from Instatic's GitHub release and has to match the SHA-256 in that
release's checksums file. The file is not proof against a release replaced at
GitHub: Instatic signs its archives, but does not publish the public key yet.

Repair removes a version once no site's record or unit and no waiting job names it
and a day has passed since it was last asked for.

x86-64 starts at 0.0.24, as server plugins do not start in the earlier downloads,
and arm64 at 1.1.0, the first with one (`FIRST_SERVER_TAG` in
`addons/instatic/app/tags.ts`). The version list leaves earlier ones out, and the
action refuses them for `create` and `update`. A recreate or a restore of a site
at an earlier version takes it to the first one.

## Sites still on Docker

Earlier releases ran each site in a container and installed Docker for it. A
record without `runtime` is such a site. Repair, which every addons update runs,
and enabling the addon queue a move for each one whose version has a server:

- A move is a job of its own and keeps the site's version. Moves and updates take
  turns, so one site is down at a time, for as long as its new unit takes to start.
- It is a recreate: when the new unit does not pass the health check, the
  container is started again. The container is removed only after the check.
- A failed move is named on the site's row and not tried again while its job
  record is kept, since each try takes the site down. One that failed before that,
  as at the download or for want of disk space, is tried again after a day, and one
  a reboot ended while it waited is tried again at once. The new try's job record
  replaces the failed one. While Docker does not answer, no move is queued.
- A container that is not as the site's record says was made by hand. It is not
  moved, and the site's row says why. This is compared again right before the site
  is taken down.
  - With other data or uploads directories, or none, it can have the only copy of the
    site's data, so nothing replaces or removes it: a move, an update, a recreate, a
    restore and a deletion, whose archive would be without that data, are refused, and
    the window and the refusal say how to save the data and remove the container. Until
    then it starts, stops and runs under its unit as it is, also one the repair of 2.5
    had stopped.
  - With only another image it has the site's own data, which that version can have
    changed. An update or a recreate asked for goes by the record, after a snapshot.
    When the new version does not serve, that same container is started again.

A site at a version without a server stays in its container until its next update
or recreate, and its window says so. Nothing makes a new container except in place
of one that cannot be started safely. `addons/instatic/docker.ts` holds all of
this, and checks each path Docker is given around it:

- `docker create` reads the environment from a `0600` copy in a `0700` directory
  of the instance's state directory, written from the content root has just
  checked and removed once the command returns. A link at `.instatic.env` would
  otherwise put another site's key into this container.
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

A container that fails a check is left stopped. One that binds the paths in the
site home is made again at its next start, at the version and port in the
instance record. One that is not as the record says is started as it is, since its
data can be elsewhere or of another version. Of its directories, the check after the
start leaves out those that are not the site's.

## Docker that is left

Once no site runs in Docker, an administrator is offered to remove it
(`addons/instatic/docker-leftover.ts`). The addon never does so by itself, and
offers it only when all of this holds:

- The package is Docker's own (`docker-ce`), as its installer installed it for
  earlier releases. One from the distribution was put there by somebody else.
- Docker has no container, volume, network or image but Instatic's, is in no
  swarm, and containerd serves no one else. No account runs a rootless Docker or
  has data of one, which needs the same packages. What cannot be read counts as
  used.

The removal checks this again, and has apt simulate it first: when a package that
is not Docker's would go too, nothing is removed. It takes out the packages and
their apt source. `/etc/docker` and `/var/lib/docker` stay. An administrator can
answer **Keep it** instead, and is not asked again. Both are refused for everyone
else.

## Email

Instatic's SMTP connector takes a host, port and optional login. SMTP Relay
knows a site by the Unix login postdrop records, which an SMTP connection does
not carry, so the addon bridges the two
(`addons/instatic/mail-bridge.ts`, `addons/instatic/mail.ts`):

- `clp-addons-instatic-mail.socket` listens on `127.0.0.25:525` with
  `Accept=yes`, and each connection runs `clp-addons instatic-mail` as root, for
  at most ten minutes. Only root can listen on a port below 1024: sites run on
  while the addon is off, and would otherwise hand their mail, password resets
  included, to any account that took the port.
- The listener knows the site by the account that holds the other end of the
  connection in `/proc/net/tcp`. It then checks that its own end is still the open
  socket it was handed, or a site could leave a message and give its port to
  another. An account below uid 1000, or whose CloudPanel site is no Instatic site,
  is refused at the greeting, and one with more than eight connections open is told
  to try later.
- Each site's unit has its own `/etc/hosts`, where `smtp-relay` is that address,
  and `MAIL_ALLOW_PRIVATE_HOSTS=1`, which lets Instatic use a private address,
  without a login or STARTTLS. Instatic still refuses an IP literal without it.
- While a site is still in Docker, the listener also has port 2525 on the gateway of
  the `clp-instatic` Docker network, which keeps containers from reaching each other,
  and `smtp-relay` is that gateway in the container. There the site is known by
  its source address, accepted only when it is an `instatic-<domain>` container
  with an instance record, labelled `clp-addon=instatic`, and running as that
  domain's site user now. A host process cannot borrow a container's address: the
  replies go to the container. A container made before the network existed cannot
  send mail until it is made again, and the dashboard names it.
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
  rebuilds ufw, so while the listener has the gateway, the `firewall` hook adds
  `allow in on clp-instatic to <gateway> port 2525 proto tcp` again after each
  rebuild. The gateway and the rule go once the last container has. Disabling the
  addon removes the listener.

After a create, update or recreate passes its health check,
`clp-addons instatic-mail-setup` runs as the site user against Instatic's SQLite
database, which that user could have replaced by anything. If Instatic has mail
tables and neither a connector nor mail defaults, it adds a login-free SMTP connector for `smtp-relay:525`,
the row Instatic's own form writes, and makes it the default sender as
`noreply@<domain>`. The instance record then keeps `mailConnected`, set too
when the mail setup was already there, so a connector the admin removes is not
added again. An Instatic without mail tables is tried again at the next update. A
site restored from backup has the mail setup of its backup, also when that is
none. In both, a connector for `smtp-relay:2525`, from when the site was in
Docker, gets the new port. The record then keeps `mailPort`. Without it, as when
the database was locked, repair tries again, which changes only the database.
Installing another version removes it.

`MAIL_ALLOW_PRIVATE_HOSTS` also lets an Instatic admin point a connector at
other private addresses: the server's own services, and the rest of the server's
private networks. A connector only speaks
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

## Restarts

An enabled `clp-instatic@<domain>.service` is what says that a site is meant to
run, over reboots too. systemd starts the server again three seconds after it ends,
however it ended and without giving up, as the site user can end it at any moment.
A unit waiting for that is shown as `restarting`.

A site still in Docker has the same unit name from the template
`clp-instatic@.service` (`addons/instatic/supervisor.ts`), which runs
`clp-addons instatic-supervise <domain>` as root. Containers have no Docker restart
policy, since Docker would start one again with nothing checked:

- The command takes the site's lock, starts the container with every check above,
  lets go of the lock, and waits in `docker wait`. A container already running is
  left alone when its directories are the site's own, and started again otherwise.
- However the container ends, the command fails and systemd runs it again. The
  same start follows a reboot, a Docker restart, and `docker stop` by hand.
- It does nothing for a site whose unit is no longer enabled, that has no
  container or instance record, or that CloudPanel no longer has.

The site's own unit file comes before the template, and removing it in a rollback
gives the site back to its container.

Stop and delete disable the unit. Start, restart, update, recreate and restore stop
it first, so it cannot start a site being replaced, and enable it once the site
serves or what ran before is back. When the unit cannot be stopped, the operation
leaves the site alone. After a rollback that did not finish the unit is disabled, so
nothing starts the site on data in an unknown state.

Repair and enabling the addon take Docker's restart policy from containers of an
earlier release and enable the units of those that run, without stopping them. They
also start a container's enabled unit that an interrupted operation left stopped. A
site whose lock is held is left to the operation holding it. Repair also starts a
site whose unit is enabled and stopped, enables the unit of one that runs without
it, and disables that of one CloudPanel no longer has.
Sites survive a reboot while the addon is off. `self-uninstall` refuses while an
operation holds a site's lock, since that operation would enable the unit again at
its end. It leaves the sites' own units, their environments and
`/opt/clp-addons/instatic`, so those sites run on. For sites still in Docker it
removes the units, leaves the containers running and names the sites that nothing
starts again. If those units cannot be removed, `clp-addons` stays installed.

## Replacement and rollback

An update, and a recreate that moves older storage or replaces a container of
another version than recorded, take a clean local snapshot before the new version
starts. The uploads are copied while the site still serves; once it is stopped,
only those whose change time or inode moved on since are copied again, and any
written less than a second before its first copy, as a later write might not show;
then the database and the key. Storage from an older release is also copied
into the site's home while the site is stopped, so moving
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
restores the previous version. What cannot be removed or restored, such as a
directory the site user has replaced by a link, is reported without stopping the
steps after it. The previous version, or the container of a site that was still in
Docker, is started only once its data is back. An instance that
was stopped before an update is started for the check and stopped again after it;
one that was crash-looping stays running. The check needs the site's unit to run
and its home page to answer without a server error; a site with no published home
page answers 404. Then `/health`, which Instatic answers itself, needs a 2xx, 3xx,
401, 403 or 503 through Nginx: a site that allows Cloudflare only refuses the
server's own address with 403, and maintenance mode answers 503, before the request
is proxied. A server that ended three times is given up on at once.

The job can be killed at any point, by the kernel or a reboot, and its site's unit
is then not what its record says. `change.json` in the instance's directory says
what is under way from before the site is stopped until all is done, and how to
undo it. Repair and the next command that changes the site finish it first. A new
version that was started and passes the check stays, so nothing written since is
lost; anything else is rolled back. A rollback disables the unit before it touches
the data, so a reboot starts nothing on data that is half back, and it puts the data
back once: what a site is sent after that stays. A rollback that
fails is not tried again: what is left is an operator's to see to, and such a site
is not moved off Docker by itself.

Both kinds of snapshot share a rolling window of five. Deletion writes a separate
final archive and does not prune earlier deletion archives.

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
