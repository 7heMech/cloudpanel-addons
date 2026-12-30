# Resource Limits

## Scope

CloudPanel writes one PHP-FPM pool file per PHP site from a template with fixed
numbers — `pm = ondemand`, `pm.max_children = 250`, `pm.max_requests = 100`,
`request_terminate_timeout = 7200s` — and offers no way to change them. Its own
PHP Settings form writes `memory_limit` and the other `php.ini` values into the
site's Nginx vhost as `PHP_VALUE` and never touches the pool. The pool file is
the PHP configuration this addon owns; `memory_limit` and `upload_max_filesize`
stay in PHP Settings on the site’s Settings tab in CloudPanel. Server memory policy for MySQL, Redis and
OOM priorities belongs here because PHP workers share the same RAM, and a
site's storage because it is one more limit of the same category. Enabled, it
turns OOM protection on, leaves service sizing and storage limits off, and
assigns no existing site to a category.

The addon owns nine directives: `pm`, `pm.max_children`, `pm.start_servers`,
`pm.min_spare_servers`, `pm.max_spare_servers`, `pm.process_idle_timeout`,
`pm.max_requests`, `request_terminate_timeout` and `rlimit_files`. The pool's
identity — `[name]`, `listen`, `user`, `group`, `listen.allowed_clients` — is
CloudPanel's, which reads its own pool files back to allocate the next site's
port, so changing any of it would make the panel and the running pool disagree
about the same site.

## Categories

Limits belong to a named category, not to a site. A site is put in one, and its
pool follows that category: editing the category rewrites every pool assigned to
it. A fleet is then tuned by deciding once what a busy site is, rather than by
opening one form per site — which is the whole reason the addon exists, since
one site at a time is what `nano` already offers.

Every site can be in a category, also one without PHP: its storage limit is for
all of them, and the PHP limits only write a pool where there is one.

A site in no category is left on whatever CloudPanel wrote. Taking one out of a
category restores the stock pool byte for byte, because leaving it on numbers
nothing claims would make every surface lie about what the box is running.

A server that has saved nothing already has three categories — Lite, Standard,
Pro — with per-site ceilings of 3, 8 and 12 workers. They are named as a plan
ladder rather than after traffic descriptions, so picking one reads like picking
a size. All three use a 200-request recycle limit. Lite and Standard use
`ondemand` with a ten-second idle timeout. Pro uses `dynamic` to avoid
process-start latency under sustained load, but starts only two workers and
retains one to three spares. A category is multiplied by every site assigned to
it, so the page states that multiplication explicitly and describes Pro as a
sparingly assigned profile. Their storage is 5, 10 and 20 GB. A new
operator-created category starts from the Lite profile rather than CloudPanel's
250-worker ceiling. A category saved without a storage limit has none, so
nothing an operator decided earlier gets one by an update.

The presets are ordinary categories: editable, renamable, deletable. They are
produced on read rather than written at install, so a read never writes, and a
deleted preset stays deleted because by then the policy file exists and says
so. Once saved, categories are operator configuration and later releases do not
replace their limits silently.

## Panel surfaces

Everything is decided at `/addons/resource-limits/`, split with the shared
`.section-shell` into Memory (with its combined budget), Sites (with a drift
notice when there is drift, and the switch for storage limits), and Categories
(with the choice of category for new sites in its header). The site table carries
selection and a bulk assignment, because moving forty sites is the ordinary
operation; from six sites it has a search and filters for drifted, type and
category, and its headings sort. Now running shows a site's limits, and whether
they are no longer its category's. While storage limits are on, two more columns
show a site's storage and how much of it is in databases. A category's description
wraps rather than being cut, as it says when to pick it. A site has nothing to
open: its category is picked in its row.

The category editor is a popup showing the name, process manager, Max PHP
workers and storage, which are what a category is chosen by; idle or spare
workers, recycling, request timeout, open files and the description sit under
More limits. Cancel, Escape, or a click on its backdrop dismisses it without
saving.

A site's Settings tab in CloudPanel shows a read-only card under the panel's own
PHP Settings form, with the category and a one-line summary of the workers the
site is running; every limit is behind an All limits toggle. Twig
cannot see either — they are in a pool file and in this addon's policy — so the
card is empty markup that fills itself from `/addons/resource-limits/site-card`
and stays hidden if it cannot. No site-scoped addon page and no extra tab: a
form there would promise that one site's limits can be changed on their own.

Successful mutations return dashboard HTML rendered from their returned state,
including partial write failures. The browser repaints in place, preserves site
selection, search and the bulk picker, closes the completed dialog and reports
the outcome with `notify`, or with `announce` alone where the page shows it.
A refused change restores its category picker without replacing the view.

## Writing the pool file

A managed directive already in the file is rewritten where it stands, so the
file keeps CloudPanel's ordering. A directive the chosen process manager does
not read is removed, because php-fpm warns about `pm.start_servers` under
`ondemand` and that warning lands in the customer's error log. One that applies
and is missing is inserted beside the managed directives that are still there,
in the order a stock pool file has them. Rendering is settled: a second pass
over its own output changes nothing.

Every write is followed by `php-fpm<version> -t` and then
`systemctl reload php<version>-fpm`. The test is what makes a bad number
recoverable: a reload signals php-fpm, which refuses a configuration it cannot
parse, keeps the old one, and reports success to systemd all the same.

Files are written for a whole assignment before anything is reloaded, and each
PHP version is reloaded once however many sites it covered. The rollback is per
version for the same reason: `php-fpm -t` tests a version's entire
configuration, so a refusal is about every file written for it, and the files
written for that version are all put back and the version reloaded again. A file
that cannot be put back does not stop the others, and is named in its site's
error.

Combinations php-fpm would refuse to start on — spare-server bounds that cross,
a value outside its range — are refused before anything is written.

## New sites and reconciliation

One category can be the one new sites join. The site ids that exist when it is
chosen are recorded, so it never reaches back over a fleet that did not ask for
it; assigning a site explicitly, including to no category, records its id too,
so a deliberate choice is not overwritten later.

Reconciliation runs as the addon's `newSites` hook, seconds after CloudPanel
saves a new site (see [Platform](platform.md#new-sites)), and as its
`repair` upkeep every fifteen minutes. It puts new sites in the default category
and rewrites an assigned site whose pool file no longer matches it. The second
half is not housekeeping: changing a site's PHP version in the panel deletes its
pool file and writes a stock one under the new version, so a tuned site silently
returns to 250 max children the moment somebody moves it from 8.2 to 8.3. The
addon page offers the same repair on demand, for an operator who does not want
to wait. An assignment for a site CloudPanel no longer has is dropped in the
same pass.

A pool matches its category when it holds the directives the category would
write, so numbers the chosen process manager never reads, such as spare servers
under `ondemand`, do not count as drift. A new site whose pool file could not be
written, such as one CloudPanel has not written yet, is not recorded as known,
so the next pass tries it again. A pass that changes nothing leaves the policy
file alone.

## Abandoned temp files

While System Tweaks is off, the upkeep also clears the temp files timed-out PHP
requests leave in `/tmp`, so a box with Resource Limits alone keeps that
cleanup, and a failed pass is only a warning. System Tweaks owns it; see
[System Tweaks](system-tweaks.md#abandoned-temp-files).

## State and privileges

Only the root gateway changes a pool. It accepts a fixed verb set, normalizes
every domain, refuses the panel's own hostname and aliases, and requires each
site to be in CloudPanel's database. `reconcile` is deliberately
not a gateway verb: it walks the whole fleet and belongs to repair.

Categories and assignments live in
`/var/lib/clp-addons/resource-limits/policy.json`, mode `0600` and root-owned; a
policy file that is not a trusted regular file is refused rather than read. A
pool file is checked the same way before it is written, and is replaced
atomically with its mode and ownership preserved.

## Memory limits

CloudPanel sizes its services once, at install, the same on every server: a
512 MB InnoDB buffer pool, 512 connections with 8 MB sort and join buffers, a
16 MB `read_rnd_buffer_size` and 128 MB in-memory temporary tables, Redis with
no limit and `noeviction`, Varnish at 512 MB and Memcached at 64 MB. On a 4 GB
server MySQL's worst case alone is many times the RAM. Nothing sets an
out-of-memory priority, so when memory runs out the kernel kills the largest
process, which is MySQL, and every site loses its database.

### Policy saved, sizes derived

Settings hold a profile (`balanced`, `database` or `cache`) and three switches,
never a size. Choosing a profile does not enable a service's sizing switch.
The budget always assumes both sizing switches are on, which its "?" says. A row does not repeat its switch: it shows
what the service uses, and a coloured word only when something waits or is not
applied. Its texts stay true while the switch is off. That Redis's cap can cost a site
its job queue stays in view; the rest is behind the "?" and in the guide.
The Redis row shows use against the profile's cap only when its switch is
enabled and the live values match the profile, so an operator's own matching
limit does not look like an active addon cap. Out-of-memory protection is independent of sizing.

The sizes come from `MemTotal` each time they are applied:

| Profile | Buffer pool | Connection budget | Redis |
| --- | --- | --- | --- |
| Balanced | 25% of RAM | 15% | 10% |
| Database-heavy | 40% | 20% | 5% |
| Cache-heavy | 15% | 10% | 20% |

A saved size would be wrong after the server is resized: unused RAM after
scaling up, and after scaling down a buffer pool bigger than the server, which
runs it out of memory at boot. Most providers resize by stopping the server, so
the sizes are worked out again when the services start:

- MySQL's unit gets `ExecStartPre=-+clp-addons sync-memory mysql`, which
  rewrites `zz-clp-addons-memory.cnf` before mysqld reads its options. `+` runs
  it as root under the unit's `User=mysql`; `-` means a failure starts MySQL on
  the last file instead of not at all.
- Redis's unit gets `ExecStartPost=-+clp-addons sync-memory redis`, which sets
  the cap once the server is ready.
- Repair, every 15 minutes, catches a resize without a reboot. Redis takes the
  new cap at once; MySQL's file changes and the page says it applies at the
  next restart.

Both hooks read the policy without the memory settings lock, which a change
holds for up to two minutes. A change saves before it applies, so after
applying, a hook reads the policy again and applies it once more if it moved:
an Off change that lands meanwhile wins. No memory change waits for MySQL or
Redis to start or stop.

A change from the page has one 120-second deadline for itself and, when a step
fails, for putting the previous settings back; each command gets what is left
of it, at most its usual 30 seconds. One change is a few seconds when nothing
hangs. `set-memory` answers with the saved settings only, and the page the
browser repaints comes from a separate `list` request, bounded as loading the
page is. The gateway's timeout for `set-memory` is the deadline, the 15-second
settings lock wait, the waits on `memory.json`'s lock, and the reply.
The MySQL switch names the save and validation in its progress message and
says on success that the sizes apply at the next restart; it does not report
the running server as resized just because the file was saved.

### MySQL

The option file is read after CloudPanel's `mysqld.cnf`, in the same directory
as the [loopback file](system-tweaks.md#database-exposure), and overrides CloudPanel’s sizing defaults. It sets the
buffer pool, one instance per GB up to 8 (MySQL itself uses one below 1 GB), and
rounds the pool down to whole 128 MB chunks per instance, since InnoDB rounds a
size up to them. `max_connections` is the connection budget divided by 8 MB,
between 100 and 512, with the per-connection buffers lowered to 2 MB sort and
join and 1 MB read and read-rnd so that 8 MB holds. In-memory temporary tables
are capped at 32 MB each, and on MySQL 8 at 5% of RAM together
(`temptable_max_ram`, between 64 MB and 1 GB). Options MariaDB does not know
carry `loose-`, so it warns and starts.

Changing a setting never restarts MySQL. The file applies at its next start,
and the page shows Pending while the file is newer than the running server's
`ExecMainStartTimestamp`, read with `TZ=UTC` rather than `--timestamp=unix`,
which needs systemd 251 and Ubuntu 22.04 has 249. Restarting would take every site's database away for
a few seconds on a switch, and nothing here is urgent enough for that. Pending
offers **Restart MySQL** instead, behind a confirmation that says so:
`restart-mysql` runs `systemctl restart` on a running server under the
settings lock, so it never lands inside a change, and only while the file is
still pending, so a second tab's button does not restart it again. It fails
naming `journalctl` if the unit is not active afterwards, and the page is drawn
again either way. A stopped server is left stopped. The restart applies any
other pending MySQL configuration too, such as System Tweaks' loopback file,
which the confirmation says. Disabling the addon waits for a restart as long
as it holds the lock. Only the service restarts: a memory change does not touch MariaDB's
activation socket, whose listeners System Tweaks restarts with it. The
dynamic `SET GLOBAL innodb_buffer_pool_size` is not used either: it needs a
login, and the [master password](#mysqls-master-password) is for storage limits
alone.

When the file changes, `mysqld --verbose --help` reads back the buffer pool and
`max_connections` it would start with. A later file or a startup option that
overrides them refuses the change and puts the previous file back, so the next
restart is not quietly ignoring the setting. A file of that name without the
marker belongs to someone else and is refused, as the loopback one is.

### Redis

Redis is capped with `CONFIG SET maxmemory` and `maxmemory-policy allkeys-lru`,
never `CONFIG REWRITE`: `redis.conf` is a conffile of the `redis-server`
package, and an edited conffile makes the next package upgrade stop at a prompt,
which unattended-upgrades handles by skipping the package, so Redis's security
updates would stop. Debian's `redis.conf` has no include directory, and an
`ExecStart=` override would have to copy the package's command line, so the
start hook is the remaining place. Switching off sets both back to what
`redis.conf` says, or Redis's defaults where it says nothing, but only when the
running Redis holds a cap Resource Limits set: `memory.json` in its state
directory records that, and a Redis restart, which drops it, clears the record.
The page, repair and Redis's start hook all rewrite that file, so each holds
its own lock while it reads and rewrites it, and none loses the other's field.
With the switch off and no such record, repair does not even read Redis's
settings, so values an operator set with `CONFIG SET` stay.

`allkeys-lru` suits a cache, which is what sites on CloudPanel use Redis for.
A site that keeps a job queue or other data it cannot lose in Redis would lose
keys at the cap, so the switch is off by default and its row says so.
A `redis.conf` with `requirepass` is left alone and the page says why; reading
the password to pass it to `redis-cli` would put it on a command line.

### The out-of-memory killer

`OOMScoreAdjust=` drop-ins give MySQL -600, nginx -500 and every site PHP-FPM
unit +300. When memory runs out the kernel then kills a PHP worker, which fails
one request and is replaced by its master, before MySQL or nginx, either of
which takes every site down. The panel's own PHP-FPM, Redis, Varnish and
Memcached keep the default. A unit's processes keep the score they started
with, so the processes in each unit's cgroup get the new value at once; switching
off writes back the score systemd shows for the unit without the drop-in. It is
on by default: it changes nothing until memory runs out, and then only which
process goes. A PHP version installed later gets its drop-in at the next repair.

No unit gets `MemoryMax=`. A cgroup limit makes the kernel kill inside the
service when it is reached, which is the outcome this avoids; the services' own
limits and the kill order do the job.

### The budget

One bar is the server's RAM. It holds MySQL (buffer pool, connection budget and
in-memory temporary tables), Redis's cap, Varnish's `-s malloc` size and
Memcached's `-m` from `/etc/memcached.conf`, then PHP's worst case: each pool's
current `pm.max_children` × the `memory_limit` in CloudPanel's `php_settings`
row. It uses the current pool, including drift, rather than the category repair
will apply. When PHP does not fit, its part runs off the end and the line below
says by how much and what to change: sites in no category or drifted back to
CloudPanel's 250 workers first, otherwise the category taking the most. A site
with an unreadable or unlimited (`-1`) `memory_limit` is not counted, and the
line says so rather than calling it a fit.

This is a planning estimate of simultaneous request limits, not RSS or an
enforced process-memory ceiling. MySQL and Redis are counted at profile sizes
even while their switches are off, since their current allowances are not known
without querying the services.

## Storage limits

A category's storage is one number for a site's files and databases together.
One switch turns the limits on for the server. It is off by default, and until
then nothing about the disk or MySQL is touched and no timer exists.

| Used | What happens |
| --- | --- |
| 80% | The site is yellow, and the administrators get one email. |
| 100% | The kernel refuses new files. The databases go on, so a shop still takes orders. |
| 110% | The site's database users lose INSERT, CREATE, ALTER and INDEX. |
| 120% | They lose UPDATE too. |
| below 115% | UPDATE comes back. |
| below 105% | Everything comes back as it was. |

The gaps keep a site at the edge from flapping. UPDATE stays until 120% because
a full site has to be able to empty itself: signing in to WordPress and moving
posts to its trash are updates. Triggers, events and
routines run with the rights of these users, so taking those is enough, and
temporary tables stay, since they are not in the site's storage. DELETE, DROP
and SELECT are never taken.

`limitsOf` in `storage-rules.ts` is the only place that says what a site is held
to. It returns a list, and the fullest entry counts, so a total over several
sites can join it.

Switching the limits on, putting a site in a category and lowering a limit all
answer with the sites that would be full at once, by name and size, and go ahead
only when the request comes back with those names. Raising the limit of a site
that is over asks nothing.

### What the limit promises

It holds a site that is careless, such as a cache or log that grows, an import
or old backups, and an ordinary break-in, such as a script that fills
the disk or a table with spam: files stop at the limit as they are written, and
databases within a minute or two of 110%.

It is no wall against somebody with a shell or the database password who sets
out to go around it. What is known of that:

- **Closed.** A path the site controls decides nothing. A database made to match
  its grant keeps no site from being blocked. What a removed user left goes on
  counting. Deleted files that are still open are counted.
- **Only shown to the administrator**, on the page and in Setup. Data that a
  database user puts [where no count has it](#data-that-counts-for-no-site), and
  files moved out of the way of [a count](#quotas-without-fstab).
- **Neither.** MySQL's temporary tables, undo and binary log grow with what a
  user does, and count for nobody. Between two checks a database can grow
  freely, and several users of a site can each add what it has left. A program can
  keep a deleted file mapped without having it open, which the count then misses,
  though the sum shows a large one. A user can give files away only with root's
  help, so no site fills another.

What is not surely a site's own never counts against it and blocks nothing. Where
closing a gap would take a growing machinery of guesses, it is shown instead: an
administrator knows whose data it is, and what to do with the site.

### The check

`clp-addons-storage.timer` runs `clp-addons storage-check` every minute, only
while the switch is on. It reads each user's use from the kernel and the size of
each database's folder, and sets each site's kernel limit to its storage less
its databases. That took 35 to 120 ms on staging; 3,000 tables add under 20 ms.

MySQL's files do not shrink when rows are deleted, so before anything is
blocked, MySQL says how much inside them is free. Files that are under the limit
with all their free space need no question. Only whole pieces of 1 MB count as
free, which rows deleted here and there do not leave, and `OPTIMIZE TABLE` needs
INSERT, so for a blocked site an administrator has to run it. It is asked only about a
site at 80% or more whose files changed since the last answer, and by the names
of its tables of 2 MB or more: 8 ms for twenty tables, where a query over 3,000
takes up to 311 ms. `information_schema_stats_expiry` is 0 for that session, as
MySQL 8 otherwise answers with sizes up to a day old. `DATA_FREE` is what counts:
`DATA_LENGTH` is an estimate that lagged far behind in tests.

ALTER and OPTIMIZE write a whole table anew in a `#sql` file beside the old one.
Those files are left out, so a rebuild blocks nobody. At the moment the new file
takes the old one's place the table is missing from the sum, so while a rebuild
runs a smaller size changes nothing either.

The folders are found under the directory the running server works in, since
CloudPanel puts it in `/home/mysql` on some systems.

An open connection keeps the rights it was opened with, in both directions.
After a change, a connection of these users that has been idle for 30 seconds is
closed, and the others when a later check finds them idle. One that is never
idle is closed after ten checks. Switching off has no check after it, so it
closes them within five seconds. When MySQL refuses that, the limits still go
off with a line in the log, and a connection from before keeps the rights it has
until it ends.

The check fails open. While MySQL does not answer, a folder cannot be read, the
kernel does not tell a user's use or quotas are off, nothing new is blocked and
nothing is given back. Files are then held to what MySQL last said of the
databases, or without that to the part that cannot be free space, and nobody is
mailed. The page says what is not held, and Setup shows it once it has lasted
five minutes. What failed is tried again every five minutes, a count every half
hour, and all but a count at the next check after a repair. A site without a
limit never waits for any of this: what it lost comes back.

Which disk a site's files are on is read only from what root alone can change: a
home is followed from `/` through root's own folders and links, up to the first
folder that others can write, and looked up in the kernel's list of mounts. A
FUSE mount that a user made is left out of that list, and the home itself is
never looked into. So a site that puts a link, a closed folder or a mount where
an FTP user's home or its own was changes nothing. Where the disk cannot be
told, its limits and rights stay as they are.

An error about one site stops no other. A limit the kernel refuses for one user
is said by name, and the rest are set. Sites that get rights back come first,
and the message names the ones MySQL refused. Only a server that does not answer
at all, or takes too long twice, ends the round.

### Who cannot be blocked

Blocking takes rights from the row that a database user of the site has in
`mysql.db` for that database. A site past 110% can still grow through anything
else, so after taking them the check asks MySQL who can still add data: a user
with rights to all databases, to single tables, through a role or through a
pattern such as `shop%`, and any other account with rights to this database.
None of those are touched, as somebody gave them on purpose and they can reach
further than this site. The page names the site and the reason, Setup too after
five minutes, and it is looked at again every five minutes.

`_` in a grant matches any character, and CloudPanel does not escape it, so the
rights to `shop_db` are also rights to `shopxdb`. Where another site in the panel
has such a database, nothing is taken from that row, and it counts as one that
cannot be blocked. One the panel does not have changes nothing, since anybody
with the grant can create it. A new database in the panel makes every blocked
site be looked at again.

### Data that counts for no site

With rights to one database only, a user can keep data outside its folder. All of
it was tried on MySQL 8.0 and MariaDB 11. The check looks for it once an hour, and at
the first check after a repair, and names:

- **A database that is not in the panel**, of 100 MB or more, that a site's grant reaches, found
  among the server's folders. It counts for no site, as an administrator can have
  made it as well.
- **Tables in MySQL's system tablespace, or in another folder** through MariaDB's
  `DATA DIRECTORY`: those that have no file in their database's folder. They are
  the site's, but MySQL only estimates their size, and a table's own options can
  keep that too small. So they block nothing, and are named whatever their size. The other
  folder can be one the site controls, so root never looks into it, and follows no
  link there. A server with `innodb_file_per_table` off has all tables there.

That is one query for the names of all tables, about 30 ms for 4,000 of them, and
the size of only those that were found. Asking MySQL for each table's tablespace
instead took two seconds. When it does not answer, what was said stands until the
next hour.

### Quotas without fstab

The kernel's own user quotas stop a write where it happens, with no gap a loop
could use. On ext4 without the `quota` feature they usually take a line in
`/etc/fstab` and a reboot, and a mistake in that line keeps a server from
booting. So the addon does it at run time: it writes an empty journaled quota
file, `/aquota.user`, remounts the disk with `usrjquota=`, and calls
`quotactl(2)` itself. `/etc/fstab` is never touched, and the `quota` package is
not needed, whose own services would act too.

`clp-addons-storage-boot.service` does the remount again at each boot, before
`local-fs.target` and so before anything writes as a site's user. Nothing waits
for it to succeed: without it a server boots with quotas off. The file is
journaled with the disk, so the counts hold across a reboot. After a crash they
can be too high by files that were deleted but still open: ext4 frees those at
the first mount, before it knows of our quota file. That is usually a few KB,
and nothing at boot tells it reliably, as `fsck` may have done it first. After a
large one, switching the limits off and on counts again.

When quotas were off while sites could write, they are counted again, and the
limits from before go at once. That the count is missing is saved before quotas
are switched on, and that it holds only afterwards, so no crash in between can
make an empty quota file pass for a full one. A kernel that has no `quota_v2`,
or cannot use the file for another reason, leaves the file and the mount alone;
only a file the kernel read and found damaged is replaced.

Counting walks the whole disk once, as a background job in the shared job store
with idle I/O and the lowest CPU priority: 19 seconds for 250,000 files on
staging. Nobody is held meanwhile. Each home is walked once, also where one lies
in another or two sites share it, and a file with several names counts once
wherever they are. The walk sees the disk through a mount of its own, on `/mnt`
in a private mount namespace, without anything that is mounted on the disk. So a
site cannot hide files under a mount or hold the walk up with one, and a second
mount of the disk counts nothing twice. A walk that could not read a part is no
count. The kernel counts too while it walks, and when a site wrote more than
64 MB or 1%, all is walked again, as it can have written or moved files
anywhere, three times at most. Deleted files that are still open are added from
`/proc`. A file can also be moved out of the walk's way, which leaves no trace: so
all that was found, whoever has it, is compared with what the disk says is taken.
When more than 1 GB and 1% is missing, all is walked again, and if it still is, the
page says so until the next count. The count holds only once the disk has it. A count that is
interrupted, also by a reboot, is started again by the check once the job store
gives the old one up, about six minutes later.

- **ext4 with the `quota` feature** counts all along, so only the limits are
  switched on. **XFS** is used when it is already mounted with user quotas; the
  page says that it takes `uquota` in `/etc/fstab` and a reboot otherwise.
- **btrfs, ZFS, a container, a read-only disk, a kernel without `quota_v2`**, or
  quotas something else set up and left off: the page gives the reason, and the
  switch stays off.
- Only the users of sites get a limit, and never one below uid 1000, `clp`, or a
  uid that two sites or two accounts share. A site whose own user is such a one,
  or one of whose users has a home on another disk, has no limit. Root ignores limits. A limit that somebody else had
  set is put back when ours goes.

Switching off, disabling the addon and so uninstalling take everything back:
first the database rights, so that nothing else was changed when MySQL does not
answer, then the limits, the mount option, the file and the units. While a
database user cannot get its rights back the limits stay on, and so does the
addon; the others get theirs. When the addon could not be disabled after the
limits were off, the next repair switches them on again. An update to a release without storage limits
waits until they are off.

### MySQL's master password

Taking rights needs MySQL's administrator, and root cannot sign in over the
socket. CloudPanel's own `clpctl db:show:master-credentials` gives the login, so
no format of its database or key is copied here. It is the only use of it in
these addons, and kept small:

- Only root asks for it, and only when a site near its limit has to be looked at
  or blocked, a blocked one gets its rights back, or once an hour for
  [data that counts for no site](#data-that-counts-for-no-site). No request carries or
  returns it.
- It stays in memory. The `mysql` client gets it as an option file on a
  descriptor: a `memfd`, which has no name and is gone with the client. It is in
  no argument, environment variable, log, state file or error.
- The statements are fixed. Names come from CloudPanel's database, must match a
  strict pattern and are quoted; one that does not is never blocked, and the
  page says so.
- A server on another machine is not used, and its databases are not counted,
  since they are not on this disk.

It works with MySQL, Percona and MariaDB. Without it the file limits still hold,
and the page says that databases are only counted.

What is taken from a user is written to `storage-rights.json` before it is
taken, with every right the user had, and the disk has it before MySQL is asked,
so neither a crash nor a power cut in between can lose it. The state has a copy
for when that file is lost or damaged. With nothing taken the file stays, empty,
until the limits are off, so that a missing one is always a lost one. MySQL's own change is flushed too before
it counts as made, as CloudPanel lets MySQL write a commit up to a second later.

A right is given back only while the user still has all we left it. A right that
somebody gave a blocked user meanwhile stays, and the others come back beside
it; one that we took and somebody gave back is taken again at the next look at
the site. Where one we left is missing, somebody changed the user on purpose, and
nothing is given back over it. That also goes for a user we left nothing, whose
new rights cannot be told from another choice.
MySQL drops the row of a user that has no right left, so one that lost its only
rights is told from one that was removed by whether its account is still there,
and whether its row would reach another database is asked anew.
CloudPanel writes a user anew when somebody edits it: with all its rights, they
are taken again and the old set still holds; with others, those are what counts.

### Extra SSH and FTP users

CloudPanel gives these their own uid, in the group of the site's user, so a
quota on that user alone would miss their files. An SSH user has a home of its
own, and an FTP user's is a folder in the site's. They count towards the site,
and each may add what the site has left. The kernel does not share that rest
between them, so together they can go over it until the next
check, for at most a minute.

CloudPanel may leave the files of a user it removes, and Linux gives the uid to the
next new user, also of another site. So the check remembers whose uid each was, and
what a removed user left counts for its site until it is deleted. When somebody else
gets the uid, only what was there before counts for the old site and only the rest for
the new one, and the page says so. Users removed while the limits were off are not
known.

### Our own addons

What an addon writes as a site's user meets the same limit. Stager's promote and
Git Deploy's checkout measure first, and refuse with nothing changed when the
site has no room. A clone is refused when it would fill the storage of the
category for new sites, which it joins while it is still being copied. That covers an Instatic site that keeps its files in its own
home, where the import can still outgrow the estimate; it then names the full
storage. WordPress Tools does so before it unpacks a plugin, also CloudPanel's
Varnish one. A fetch
that ran into the limit is cleaned up with `git prune`, as Git leaves the part it
got behind and would keep the site full. After any other failure nothing is
pruned, as that also deletes commits nothing points to any more. Any other write that fails while the site has no room
says that its storage is full. Instatic's snapshots and Stager's database dumps
are root's own files and count towards no site. CloudPanel's own backups in a
site's home do.

Panel Tweaks shows the kernel's numbers while there are any, so both pages say
the same.

### The email

One email, for all sites that passed 80% since the last one, goes to the active
administrators the way [account emails](system-tweaks.md#account-emails) go, with
their sender and look. While those have no sender, none is sent. Another one
about the same site needs a day below 80% in between. It is sent by a unit of its
own, so neither the check nor a request waits for mail. When Postfix does not
take it and no account email is on, whose timer would try again, it is due again
ten minutes later.

## Renamed from PHP Resources

An update moves a `php-resources` policy and enabled record to
`resource-limits`; a disabled install keeps its categories without being
enabled. Old URL paths redirect, with their suffix, query and method, after the
admin gate, so a site Settings card loaded before the panel reloads still works.
No old config, state directory or lock is kept. A PHP Resources change the
earlier version is still applying would write its old policy back, so an update
or install waits up to five minutes for it, and a repair leaves the move to the
next repair.

Memory settings saved in System Tweaks move to Resource Limits' own files. An
enabled System Tweaks with a memory protection on enables Resource Limits to
keep it; the switches of a disabled one stay off. Settings that are invalid or
differ from Resource Limits' own are dropped from System Tweaks with one warning
naming them, and Resource Limits keeps its own. Conflicting settings never stop
an update or a repair, and when there is nothing to move it takes no lock. A
lock still held after its wait skips the move in a repair, which tries again
next time, and fails an update, which then undoes the move for the binary it
restores.

Memory settings and runtime state are root-only regular files. The settings
lock serialises changes and upkeep; repair and new-site runs leave the memory
step to a change that holds it. Service start hooks read without the lock and
check the enabled config, so disabling the addon cannot recreate withdrawn
limits. Withdrawing waits as long as a change can hold the lock, since once the
enabled config is gone nothing would retry it. Disabling keeps PHP's saved
policy and current pools, withdraws memory sizing and OOM overrides, and leaves
MySQL's running sizes until its next restart.
